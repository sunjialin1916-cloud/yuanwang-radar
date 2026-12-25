// 联动观测 CLI。
//   node scripts/linkage.mjs                  → 计算今天（或指定日期）并只打印摘要，不写库
//   node scripts/linkage.mjs --apply          → 计算并写入 research.db 的 linkage_observation
//   node scripts/linkage.mjs --themes ai_compute,cpo --apply
//   node scripts/linkage.mjs --summary --metric overnight   → 读库输出某日结论（不计算）
//   node scripts/linkage.mjs --summary --json               → 机读输出
import { config } from '../src/config.mjs';
import { initResearchDb } from '../src/research/ledger.mjs';
import { computeLinkage, recordLinkage, summarizeLinkage, LINKAGE_RULE_VERSION } from '../src/research/linkage.mjs';

const argv = process.argv.slice(2);
const flag = (k) => argv.includes(`--${k}`);
const opt = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

const themeIds = (opt('themes') || '').split(',').map((s) => s.trim()).filter(Boolean);
const themes = themeIds.length ? config.themes.filter((t) => themeIds.includes(t.id)) : config.themes;
const metric = opt('metric', 'overnight');

if (flag('summary')) {
  const db = initResearchDb();
  const out = summarizeLinkage(db, { tradeDate: opt('date'), metric });
  if (flag('json')) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }
  if (!out.tradeDate) { console.log('库里还没有联动观测记录，先跑一次不带 --summary 的命令（加 --apply 落库）。'); process.exit(0); }
  console.log(`联动观测（${out.metric}）交易日 ${out.tradeDate}，共 ${out.themes.length} 个主题`);
  for (const t of out.themes) {
    const mark = t.stablePass ? '✅稳定' : t.observeCount ? '◐单窗口' : '·未达标';
    const pairs = t.pairs.slice().sort((a, b) => Math.abs(b.windows?.[60]?.corr || 0) - Math.abs(a.windows?.[60]?.corr || 0)).slice(0, 3)
      .map((p) => `${p.aCode}~${p.peerCode} r20=${fmt(p.windows[20]?.corr)} r60=${fmt(p.windows[60]?.corr)}`).join(' ; ');
    console.log(`${mark} ${t.themeId.padEnd(14)} 稳定对=${t.stableCount} 单窗口=${t.observeCount} | ${pairs}`);
  }
  process.exit(0);
}

const t0 = Date.now();
const { rows, dataVersion } = await computeLinkage({ cfg: config, themes });
const byState = new Map();
for (const r of rows) byState.set(`${r.metric}/${r.state}`, (byState.get(`${r.metric}/${r.state}`) || 0) + 1);
console.log(`规则 ${LINKAGE_RULE_VERSION} 数据口径 ${dataVersion}`);
console.log(`主题 ${themes.length} 个，写出 ${rows.length} 行，耗时 ${Date.now() - t0}ms`);
for (const [k, v] of [...byState.entries()].sort()) console.log(`  ${k.padEnd(28)} ${v}`);
const stable = [...new Set(rows.filter((r) => r.metric === 'overnight' && r.stablePass).map((r) => r.themeId))];
console.log(`隔夜通道稳定达标的主题：${stable.length ? stable.join(', ') : '无'}`);

if (flag('apply')) {
  const res = recordLinkage(rows, { tradeDate: opt('date') });
  console.log(`已写入 linkage_observation：${res.written} 行（trade_date=${res.date}）`);
} else {
  console.log('未落库（加 --apply 才会写库）');
}

function fmt(x) { return Number.isFinite(x) ? x.toFixed(2) : '--'; }
