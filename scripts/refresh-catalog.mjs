// 获取东方财富行业板块 + 概念板块目录，作为主题映射字典。
// 仅用于名称/代码字典；运行期行情由 src/lib/providers.mjs 实时拉取。
import fs from 'node:fs/promises';
import path from 'node:path';

const OUT = path.resolve('data/catalog/boards.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

// 东财 push2 clist 在部分 Windows Node/undici TLS 栈下会被断开连接；curl.exe（Win10+ 自带）稳定。
async function fetchTextCurl(url) {
  const { stdout } = await run('curl.exe', ['-s', '-S', '--compressed', '--max-time', '25', '-A', UA, '-e', 'https://quote.eastmoney.com/', url], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return stdout;
}

async function getJson(url, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const text = await fetchTextCurl(url);
      const json = JSON.parse(text);
      if (!json.data) throw new Error('empty data');
      return json;
    } catch (e) {
      last = e;
      await sleep(800 * (i + 1));
    }
  }
  throw last;
}

async function fetchKind(kind, fsValue) {
  const rows = [];
  for (let pn = 1; pn <= 20; pn++) {
    const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=${pn}&pz=100&po=0&np=1&fltt=2&invt=2&fid=f12&fs=${encodeURIComponent(fsValue)}&fields=f2,f3,f8,f12,f14,f62`;
    const json = await getJson(url);
    const diff = json.data.diff || [];
    for (const d of diff) rows.push({ kind, code: d.f12, name: String(d.f14).trim() });
    if (diff.length < 100) break;
    await sleep(220);
  }
  return rows;
}

const clean = (rows) => rows.filter((r) => r.name && !/昨日|连板|涨停|跌停|ST股|低价股|历史新|近期复牌|次新股|含一字|百元股|破净股|高送转/.test(r.name)
  && !/(融资融券|富时罗素|标准普尔|MSCI|沪股通|深股通|茅指数|宁组合|基金重仓|QFII|社保重仓|机构重仓|预盈预增|预亏预减|举牌|股权转让|壳资源|微盘股|专精特新|参股|转债标的|新三板|券商重仓|证金持股|汇金持股|养老金|送转预期|破发股|贬值受益|RCEP|融资|内贸流通|西部大开发|东北振兴|长三角|粤港澳|成渝|自贸区|一带一路|雄安|京津冀|国企改革|央企|国企|混改|并购重组|资产重组|债转股|PPP|特色小镇|乡村振兴|昨日)/.test(r.name));

const [industry, concept] = await Promise.all([
  fetchKind('industry', 'm:90+t:2+f:!50'),
  fetchKind('concept', 'm:90+t:3+f:!50'),
]);
const payload = {
  generatedAt: new Date().toISOString(),
  source: '东方财富 push2.eastmoney.com clist (m:90 t:2 行业 / t:3 概念)',
  note: '目录仅做名称→代码字典；不含收益结论。统计口径类概念不进主题映射。',
  counts: { industry: clean(industry).length, concept: clean(concept).length },
  boards: { industry: clean(industry), concept: clean(concept) },
};
await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(payload, null, 1), 'utf8');
console.log(`已写入 ${OUT}: 行业 ${payload.counts.industry} / 概念 ${payload.counts.concept}`);
console.log('行业:', payload.boards.industry.map((b) => b.name).join('、'));
console.log('概念:', payload.boards.concept.map((b) => b.name).join('、'));
