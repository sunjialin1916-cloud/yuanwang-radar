// 本地持久化：快照、分析、早报、状态；不依赖数据库服务。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RUNTIME = path.join(ROOT, 'runtime');
const DATA = path.join(RUNTIME, 'data');
const DIRS = { snaps: path.join(DATA, 'snapshots'), ticks: path.join(DATA, 'ticks'), reports: path.join(RUNTIME, 'reports'), alerts: path.join(DATA, 'alerts') };

export async function ensureDirs() { for (const d of Object.values(DIRS)) await fs.mkdir(d, { recursive: true }); await fs.mkdir(DATA, { recursive: true }); }

async function writeJsonAtomic(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`; await fs.writeFile(tmp, JSON.stringify(obj, null, 1), 'utf8'); await fs.rename(tmp, file);
}
async function readJson(file) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; } }
async function appendJsonl(dir, name, obj) { await fs.mkdir(dir, { recursive: true }); await fs.appendFile(path.join(dir, name), JSON.stringify(obj) + '\n', 'utf8'); }
async function readJsonlRecent(dir, name, sinceTs) {
  let txt; try { txt = await fs.readFile(path.join(dir, name), 'utf8'); } catch { return []; }
  const out = []; for (const line of txt.split('\n')) { if (!line) continue; try { const o = JSON.parse(line); if ((o.at || 0) >= sinceTs) out.push(o); } catch { /* skip corrupted line */ } }
  return out;
}

export const store = {
  saveSnapshot: (s) => appendJsonl(DIRS.snaps, `${new Date(s.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })}.jsonl`, s),
  async lastSnapshots(n = 2) {
    const now = new Date(); const names = [];
    for (let i = 0; i < 5; i++) { const d = new Date(now.getTime() - i * 86400e3); names.push(`${d.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })}.jsonl`); }
    for (const name of names) { try { const txt = await fs.readFile(path.join(DIRS.snaps, name), 'utf8'); const lines = txt.split('\n').filter(Boolean).slice(-n); if (lines.length) return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse(); } catch { /* next */ } }
    return [];
  },
  async recentSnaps(hours = 6) { const since = Date.now() - hours * 3600e3; const all = []; for (const name of await listDir(DIRS.snaps)) { if (!name.endsWith('.jsonl')) continue; all.push(...await readJsonlRecent(DIRS.snaps, name, since)); } return all.sort((a, b) => a.at - b.at); },
  async alerts(hours = 24) { const since = Date.now() - hours * 3600e3; for (const name of await listDir(DIRS.alerts)) { if (name < `${new Date(since).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })}`) continue; } const all = []; for (const name of (await listDir(DIRS.alerts)).slice(-3)) all.push(...await readJsonlRecent(DIRS.alerts, name, since)); return all.sort((a, b) => b.at - a.at).slice(0, 200); },
  appendAlerts: (alerts) => Promise.all(alerts.map((a) => appendJsonl(DIRS.alerts, `${new Date(a.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })}.jsonl`, a))),
  async saveTick(date, tick) {
    const file = path.join(DIRS.ticks, `${date}.json`); const cur = (await readJson(file)) || { date, ticks: [] };
    cur.ticks = cur.ticks.filter((t) => t.at !== tick.at); cur.ticks.push(tick); if (cur.ticks.length > 300) cur.ticks = cur.ticks.slice(-300);
    await writeJsonAtomic(file, cur); await writeJsonAtomic(path.join(DIRS.ticks, 'latest.json'), tick); return tick;
  },
  latestTick: () => readJson(path.join(DIRS.ticks, 'latest.json')),
  async ticksToday() { const date = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }); return (await readJson(path.join(DIRS.ticks, `${date}.json`))) || { date, ticks: [] }; },
  saveReport: (name, text, json) => (async () => { const file = path.join(DIRS.reports, name); await fs.mkdir(DIRS.reports, { recursive: true }); await fs.writeFile(file, text, 'utf8'); if (json) await writeJsonAtomic(path.join(RUNTIME, 'data', 'morning', name.replace(/\.md$/, '.json')), json); return file; })(),
  async listReports() { const names = (await listDir(DIRS.reports)).filter((n) => n.endsWith('.md') || n.endsWith('.html')).sort().reverse(); return names; },
  readReport: (name) => { if (!/^[a-zA-Z0-9._-]+$/.test(name)) return null; return fs.readFile(path.join(DIRS.reports, name), 'utf8'); },
  getState: () => readJson(path.join(RUNTIME, 'state.json')),
  saveState: (state) => writeJsonAtomic(path.join(RUNTIME, 'state.json'), state),
  dataRoot: () => DATA,
  readJson, writeJsonAtomic,
  DIRS, DATA,
};
async function listDir(dir) { try { return await fs.readdir(dir); } catch { return []; } }

export async function pruneOldSnapshots(cfg) { // 只保留最近 keepDays 天的快照文件
  const days = cfg.storage?.keepDays || 180; const cutoff = new Date(Date.now() - days * 86400e3).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  for (const name of await listDir(DIRS.snaps)) { if (name.endsWith('.jsonl') && name.slice(0, 10) < cutoff) { try { await fs.unlink(path.join(DIRS.snaps, name)); } catch { /* ignore */ } } }
}
