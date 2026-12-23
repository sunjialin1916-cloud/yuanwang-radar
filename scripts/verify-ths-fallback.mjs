// 同花顺备用源冒烟：不写 tick、不推送提醒。用最近一次真实快照 + 真实同花顺快照，
// 把分析时刻固定在当天 10:00（盘中），验证“东财缺数据时”的验证链路。仅用于诊断，不代表真实盘中状态。
import { config } from '../src/config.mjs';
import { analyzeTick, mergeCnIndices } from '../src/lib/orchestrator.mjs';
import { fetchThsMarket, fetchCnIndices, fetchBoards } from '../src/lib/providers.mjs';
import { store } from '../src/lib/store.mjs';
import { shParts } from '../src/lib/time.mjs';

const started = Date.now();
const snaps = await store.lastSnapshots(1);
if (!snaps.length) throw new Error('没有历史快照，先运行 npm start 或 npm run tick');
const base = snaps[0];
// 刻意保留快照里采集时点的旧 session（通常是非交易时段），验证 analyzeTick 会用 now 重新判定盘中。
const snapshot = base;

const ths = await fetchThsMarket();
console.log(`[1] fetchThsMarket: ${ths ? `returned ${ths.returnedCount}/${ths.requestedCount}, missing=${ths.missingCodes.join(',') || '无'}, ${Date.now() - started}ms` : 'failed'}`);
if (!ths) process.exit(2);
const thsMain = ths.indices.filter((x) => ['000001', '399001', '399006', '000688'].includes(x.code));
console.log(`[2] THS 主要指数: ${thsMain.map((x) => `${x.name} ${x.price} ${x.pct}%`).join(' | ')}`);
const merged = mergeCnIndices(null, ths.indices);
console.log(`[3] mergeCnIndices(no-eastmoney): source=${merged.source}, count=${merged.indices.length}`);

const codes = [...new Set(config.themes.flatMap((t) => t.boards))];
const emIdx = await Promise.allSettled([fetchCnIndices(config), fetchBoards(codes)]);
console.log(`[4] 东财当前可用性（仅诊断，不阻断 THS 链路）: 指数=${emIdx[0].status === 'fulfilled' && emIdx[0].value ? 'ok' : 'fail'} 板块=${emIdx[1].status === 'fulfilled' && emIdx[1].value ? 'ok' : 'fail'}`);

const t0 = Date.now();
// 周末做诊断时，把“分析时刻”回退到最近一个工作日 10:00；并强制空东财输入，确实验证同花顺备用链路。
const d = new Date(base.at); d.setHours(12, 0, 0, 0); while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
const day = shParts(d).date;
const r = await analyzeTick({ snapshot, cnIndices: [], cnBoards: [], thsMarket: ths, cfg: config, now: Date.parse(`${day}T10:00:00+08:00`) });
const a = r.analysis;
const thsThemes = a.themes.filter((t) => t.aSource === 'ths').length;
const graded = a.themes.filter((t) => ['A', 'B'].includes(t.grade)).map((t) => `${t.name}:${t.grade}`);
console.log(`[5] analyzeTick: ${Date.now() - t0}ms, themes=${a.themes.length}, THS验证主题=${thsThemes}, 东财主题=${a.themes.filter((t) => t.aSource === 'eastmoney').length}, A/B级=${graded.join(',') || '无'}`);
console.log(`[6] 情绪: ${a.cnSentiment.score} ${a.cnSentiment.state}, ratio=${a.cnSentiment.ratio}, up=${a.cnSentiment.totalUp}, breadthCount=${a.cnSentiment.breadthCount}/${a.cnSentiment.totalCount}`);
console.log(`[7] dataIssues(${a.dataIssues.length}): ${a.dataIssues.join(' | ').slice(0, 600)}`);
console.log(`[8] dataNotes: ${a.dataNotes.join(' | ')}`);
const row = a.themes.find((t) => t.aSource === 'ths');
if (row) console.log(`[9] 示例: ${row.name} grade=${row.grade} action=${row.action} aPct=${row.aPct} 缺口=${row.gapPct}% 自开盘=${row.fromOpenPct}% 验证=${row.reactionTag} aSource=${row.aSource}`);
const fades = a.themes.filter((t) => t.reaction === 'fade').map((t) => `${t.name}(缺口${t.gapPct}/自开盘${t.fromOpenPct})`);
console.log(`[9b] 高开兑现标记: ${fades.join('、') || '无'}`);
console.log(`[10] 用时 ${Date.now() - started}ms；本次为诊断调用，未写 reports/tick`);
if (!thsThemes) { console.error('THS fallback 未进入主题验证'); process.exit(3); }
if (!a.dataNotes.some((x) => x.includes('同花顺金融数据 API'))) { console.error('THS 数据说明缺失'); process.exit(4); }
