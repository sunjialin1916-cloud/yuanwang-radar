// 阶段 A：初始化研究账本、索引原始证据，并把已保存的历史 tick 幂等导入 signal_ledger。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initResearchDb, recordTickSignals, indexEvidence, RULE_VERSION, configHash, RESEARCH_ROOT, RESEARCH_DB } from '../src/research/ledger.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = initResearchDb();
console.log(`research db ready: ${path.relative(ROOT, RESEARCH_DB)} (${fs.statSync(RESEARCH_DB).size} bytes), ruleVersion=${RULE_VERSION}, configHash=${configHash()}`);
db.close();

const tickDir = path.join(ROOT, 'runtime', 'data', 'ticks');
let sawTicks = 0;
for (const f of fs.readdirSync(tickDir).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort()) {
  const j = JSON.parse(fs.readFileSync(path.join(tickDir, f), 'utf8'));
  const ticks = Array.isArray(j) ? j : j.ticks || [];
  for (const tick of ticks) { const r = recordTickSignals(tick); sawTicks++; }
  console.log(`replayed ticks ${f}: ${ticks.length}`);
}
const snapDir = path.join(ROOT, 'runtime', 'data', 'snapshots');
let indexed = 0;
for (const f of fs.readdirSync(snapDir).filter((n) => n.endsWith('.jsonl'))) { indexEvidence('raw_snapshot_jsonl', path.join(snapDir, f), f.slice(0, 10)); indexed++; }
for (const f of fs.readdirSync(tickDir).filter((n) => n.endsWith('.json'))) { indexEvidence('raw_tick_json', path.join(tickDir, f), f.slice(0, 10)); indexed++; }
indexEvidence('historical_ths_index_kline', path.join(RESEARCH_ROOT, 'ths-tech-history.json'), null);

const db2 = initResearchDb();
const count = (table) => db2.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
console.log(`signal_ledger=${count('signal_ledger')} rows (ticks=${sawTicks}), evidence_index=${count('evidence_index')} files, linkage_observation=${count('linkage_observation')} (stage C 尚未开始), outcome=${count('outcome')} (未开始), research_meta=${count('research_meta')} (ledger已索引 ${indexed} 个原始文件)`);
console.log('tables: ' + db2.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((x) => x.name).join(', '));
db2.close();
