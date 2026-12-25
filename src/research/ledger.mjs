// 研究账本（阶段 A）：用 Node 内置 node:sqlite 记录每个 tick × 每个主题的信号快照。
// 只追加客观特征与当时结论；不改变交易逻辑。重复写同一个 tick/theme 幂等覆盖。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { shParts } from '../lib/time.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RESEARCH_ROOT = path.join(ROOT, 'runtime', 'research');
export const RESEARCH_DB = path.join(RESEARCH_ROOT, 'research.db');
export const RULE_VERSION = 'v2.2-evidence-gate-slot-idempotent';

// 规则可追溯：configHash 必须覆盖所有会改变评级的文件，否则改了 engine 阈值账本标签仍不变。
const HASHED_FILES = ['config.mjs', 'lib/engine.mjs', 'lib/time.mjs'];
export function configHash() {
  try {
    const h = crypto.createHash('sha256');
    for (const f of HASHED_FILES) h.update(fs.readFileSync(path.join(ROOT, 'src', f)));
    return h.digest('hex').slice(0, 16);
  } catch { return null; }
}

// 联动观测：A股板块 vs 海外标的。lag 表示 peer 相对 A股 的错位交易日数，
// 主口径 lag=1（昨夜外围 → 今日A股），所以 lag 必须进唯一键，否则两个口径会互相覆盖。
export function linkageDdl(name = 'linkage_observation') {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT, trade_date TEXT NOT NULL, theme_id TEXT NOT NULL, a_code TEXT NOT NULL,
  peer_code TEXT NOT NULL, peer_market TEXT, window_len INTEGER NOT NULL, lag INTEGER NOT NULL DEFAULT 1,
  metric TEXT NOT NULL DEFAULT 'daily',
  start_date TEXT, end_date TEXT,
  n INTEGER, corr REAL, beta REAL, p_value REAL, state TEXT, pass INTEGER, pass20 INTEGER, pass60 INTEGER,
  stable_pass INTEGER, observe_only INTEGER, fade INTEGER NOT NULL DEFAULT 0, reason TEXT, data_as_of TEXT, data_version TEXT,
  rule_version TEXT NOT NULL, computed_at INTEGER NOT NULL,
  UNIQUE(trade_date, theme_id, a_code, peer_code, peer_market, window_len, lag, metric, rule_version)
);`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS signal_ledger (
  signal_id TEXT PRIMARY KEY, decision_at INTEGER, trade_date TEXT, hhmm TEXT, theme_id TEXT, theme_name TEXT,
  phase TEXT, grade TEXT, action TEXT, prompt TEXT, direction TEXT, strength REAL, driver_avg REAL,
  gap_pct REAL, from_open_pct REAL, reaction TEXT, reaction_tag TEXT, a_pct REAL, a_source TEXT,
  features_json TEXT NOT NULL, reasons_json TEXT, missing_fields TEXT, rule_version TEXT NOT NULL,
  config_hash TEXT, snapshot_at INTEGER, evidence_path TEXT, evidence_sha256 TEXT, created_at INTEGER NOT NULL,
  slot_key TEXT, valid INTEGER NOT NULL DEFAULT 1, invalid_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_signal_date_theme ON signal_ledger(trade_date, theme_id);
CREATE INDEX IF NOT EXISTS idx_signal_slot ON signal_ledger(trade_date, slot_key);
${linkageDdl()}
CREATE TABLE IF NOT EXISTS outcome (
  signal_id TEXT NOT NULL, horizon TEXT NOT NULL, t0 INTEGER, entry_rule TEXT, entry_at INTEGER, entry_price REAL,
  exit_at INTEGER, exit_price REAL, raw_return REAL, benchmark_return REAL, excess_return REAL, mfe REAL, mae REAL,
  tradable INTEGER, actual_minutes REAL, lunch_crossed INTEGER NOT NULL DEFAULT 0,
  cost_assumption TEXT, data_as_of INTEGER, rule_version TEXT, computed_at INTEGER,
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

// 供测试与迁移脚本复用（不含 PRAGMA）
export const RESEARCH_SCHEMA = SCHEMA;

// 旧库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，必须显式迁移。
export function migrateResearchDb(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(signal_ledger)').all().map((c) => c.name));
  if (!cols.has('slot_key')) db.exec('ALTER TABLE signal_ledger ADD COLUMN slot_key TEXT');
  if (!cols.has('valid')) db.exec('ALTER TABLE signal_ledger ADD COLUMN valid INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('invalid_reason')) db.exec('ALTER TABLE signal_ledger ADD COLUMN invalid_reason TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_signal_slot ON signal_ledger(trade_date, slot_key)');
}

// 联动表补 lag/metric 列：唯一键要包含它们，SQLite 不能改约束，只能整表重建并搬数据。
export function migrateLinkageLag(db) {
  const cols = db.prepare('PRAGMA table_info(linkage_observation)').all().map((c) => c.name);
  if (!cols.length || (cols.includes('lag') && cols.includes('metric'))) return false;
  // 只搬两边都有的列，新增列走默认值。
  const next = db.prepare('PRAGMA table_info(linkage_observation)').all(); // 占位，重建后再取
  const keep = cols.filter((c) => c !== 'id').join(', ');
  db.exec('BEGIN');
  try {
    db.exec(linkageDdl('linkage_observation_v2'));
    db.exec(`INSERT INTO linkage_observation_v2 (${keep}) SELECT ${keep} FROM linkage_observation`);
    db.exec('DROP TABLE linkage_observation');
    db.exec('ALTER TABLE linkage_observation_v2 RENAME TO linkage_observation');
    db.exec('COMMIT');
    return true;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function initResearchDb() {
  fs.mkdirSync(RESEARCH_ROOT, { recursive: true });
  const db = new DatabaseSync(RESEARCH_DB);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);
  migrateResearchDb(db);
  migrateLinkageLag(db);
  return db;
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function safeName(s) { return String(s || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 120); }

// 账本主键必须由「交易日 + 5 分钟档位 + 主题」决定，不能用毫秒时间戳。
// 旧实现用 tick-${now}，同一档位重复触发（如 10:45:01 与 10:45:58）会各写一整套行，
// 未来算 outcome 时重复计数；非交易时段的手工触发也会污染样本。
export function slotKeyOf(at, stepMinutes = 5) {
  const p = shParts(new Date(at));
  const slot = Math.floor(p.minutes / stepMinutes) * stepMinutes;
  return `${p.date} ${slot}`;
}

// 记录一个已生成的 tick：先落原始特征证据，再为每个主题写一条账本（不提示的也写）。
// 非交易时段（或日历未覆盖）直接跳过，不写证据也不写账本。
export function recordTickSignals(tick, { init = initResearchDb, evidenceRoot = RESEARCH_ROOT, stepMinutes = 5 } = {}) {
  const now = Date.now(); const ruleVersion = RULE_VERSION; const cfgHash = configHash();
  const session = tick.session || null;
  if (session && session.isTrading !== true) return { signals: 0, skipped: 'non-trading-session', ruleVersion, configHash: cfgHash };
  if (session && session.analysisAllowed === false) return { signals: 0, skipped: 'calendar-uncovered', ruleVersion, configHash: cfgHash };
  const date = tick.date || shParts(new Date(tick.at || now)).date;
  const slotKey = tick.slotKey || slotKeyOf(tick.at || now, stepMinutes);
  const tickId = `slot-${slotKey.replace(/[^\w]/g, '-')}`;
  const evidenceRel = path.join('evidence', date, `${safeName(tickId)}.json`);
  const evidenceAbs = path.join(evidenceRoot, evidenceRel);
  fs.mkdirSync(path.dirname(evidenceAbs), { recursive: true });
  const summary = {
    tickId, slotKey, date, hhmm: tick.hhmm, at: tick.at, generatedAt: tick.analysis?.generatedAt, session,
    snapshotAt: tick.analysis?.at, thsMeta: tick.thsMeta || null, alerts: tick.alerts || [],
    thesis: { themes: tick.analysis?.themes || [], cnSentiment: tick.analysis?.cnSentiment || null, playbook: tick.analysis?.playbook || null },
  };
  const json = JSON.stringify(summary);
  fs.writeFileSync(evidenceAbs, json, 'utf8');
  const evHash = sha256(json);
  const evidencePath = path.relative(ROOT, evidenceAbs).replaceAll('\\', '/');
  const db = init();
  try {
    migrateResearchDb(db);
    const pb = tick.analysis?.playbook || {}; const doIds = new Set((pb.do || []).map((x) => x.id)); const watchIds = new Set((pb.watch || []).map((x) => x.id));
    const stmt = db.prepare(`INSERT INTO signal_ledger (signal_id, decision_at, trade_date, hhmm, theme_id, theme_name, phase, grade, action, prompt, direction, strength, driver_avg, gap_pct, from_open_pct, reaction, reaction_tag, a_pct, a_source, features_json, reasons_json, missing_fields, rule_version, config_hash, snapshot_at, evidence_path, evidence_sha256, created_at, slot_key, valid, invalid_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(signal_id) DO UPDATE SET decision_at=excluded.decision_at, trade_date=excluded.trade_date, hhmm=excluded.hhmm, theme_name=excluded.theme_name, phase=excluded.phase, grade=excluded.grade, action=excluded.action, prompt=excluded.prompt, direction=excluded.direction, strength=excluded.strength, driver_avg=excluded.driver_avg, gap_pct=excluded.gap_pct, from_open_pct=excluded.from_open_pct, reaction=excluded.reaction, reaction_tag=excluded.reaction_tag, a_pct=excluded.a_pct, a_source=excluded.a_source, features_json=excluded.features_json, reasons_json=excluded.reasons_json, missing_fields=excluded.missing_fields, rule_version=excluded.rule_version, config_hash=excluded.config_hash, snapshot_at=excluded.snapshot_at, evidence_path=excluded.evidence_path, evidence_sha256=excluded.evidence_sha256, created_at=excluded.created_at, slot_key=excluded.slot_key, valid=excluded.valid, invalid_reason=excluded.invalid_reason`);
    let rows = 0;
    for (const t of tick.analysis?.themes || []) {
      const missing = [];
      if (t.aState !== 'live') missing.push('aBoardData'); else { if (t.gapPct == null) missing.push('gapPct'); if (t.fromOpenPct == null) missing.push('fromOpenPct'); }
      if (t.aState === 'live') { if (t.mainNetPct == null) missing.push('mainNetPct'); if (t.breadthRatio == null) missing.push('breadthRatio'); }
      const prompt = doIds.has(t.id) ? 'actionable' : watchIds.has(t.id) ? 'watch_only' : 'not_prompted';
      const phase = tick.analysis?.playbook?.openingLock ? 'opening_lock' : (t.reaction && t.reaction !== 'unknown' ? t.reaction : t.aState === 'live' ? 'live_unclassified' : 'premarket_observation');
      const features = {
        direction: t.direction, driverAvg: t.driverAvg, strength: t.strength, aState: t.aState, aPct: t.aPct, aSource: t.aSource,
        gapPct: t.gapPct ?? null, fromOpenPct: t.fromOpenPct ?? null, reaction: t.reaction ?? 'unknown', reactionTag: t.reactionTag ?? null,
        breadthRatio: t.breadthRatio ?? null, mainNetPct: t.mainNetPct ?? null, netTotal: t.netTotal ?? null, aOpenCount: t.aOpenCount ?? 0,
        evidenceComplete: t.evidenceComplete ?? null, evidenceMissing: t.evidenceMissing || [],
        drivers: t.drivers || [], boards: t.boards || [], source: 'tick.analysis',
      };
      stmt.run(`${tickId}:${t.id}:theme`, tick.at || now, date, tick.hhmm || null, t.id, t.name || null, phase, t.grade || null, t.action || null, prompt,
        t.direction || null, t.strength ?? null, t.driverAvg ?? null, t.gapPct ?? null, t.fromOpenPct ?? null, t.reaction ?? null, t.reactionTag ?? null,
        t.aPct ?? null, t.aSource ?? null, JSON.stringify(features), JSON.stringify(t.risks || []), JSON.stringify(missing), ruleVersion, cfgHash,
        tick.analysis?.at ?? tick.at ?? null, evidencePath, evHash, now, slotKey, 1, null);
      rows++;
    }
    // 同一档位重跑只保留一条 meta，避免 research_meta 无限膨胀
    db.prepare("DELETE FROM research_meta WHERE kind='tick_record' AND job_run=?").run(tickId);
    db.prepare('INSERT INTO research_meta (kind, rule_version, config_hash, job_run, status, artifact_path, artifact_sha256, note, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('tick_record', ruleVersion, cfgHash, tickId, 'recorded', evidencePath, evHash, `signals=${rows}; slot=${slotKey}; tickDate=${date} ${tick.hhmm || ''}`, now);
    return { signals: rows, slotKey, tickId, evidence: evidenceRel, evidenceSha256: evHash, ruleVersion, configHash: cfgHash };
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
