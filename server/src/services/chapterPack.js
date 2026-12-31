// 章节数据包（chapter pack）：把「写这一章真正需要的资料」装配成结构化对象，供 AI 路由与前端预览共用。
// 2026-12-24 从 services/context.js 拆出；context.js 保留同名 re-export，老调用零改动。
import { countWords } from '../utils.js';
import { buildStyleProfile } from './qualityGate.js';
import { buildLayeredMemoryBlock } from './memoryEngine.js';
import { onDataRev } from './cacheRev.js';

function chTitle(chapters, id) {
  const c = chapters.find((x) => x.id === id);
  return c ? c.title : '';
}

/* ================================================================
 * 章节写作包（紧凑版）—— 给 /ai/plan 与 /ai/write(fromSummary/continue/polish) 用
 * 不再把 6.7 万字总纲原文整本灌进每次写作调用（那会把关键约束稀释到 8 万 token 里）。
 * ================================================================ */
const STOP2 = new Set(['一个', '什么', '这个', '那个', '自己', '我们', '他们', '不是', '没有', '可以', '因为', '所以']);

function bigrams(s) {
  const t = String(s || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    if (!STOP2.has(g)) out.add(g);
  }
  return out;
}

/* ------------------------------ 从总纲（category=大纲）按当前章号智能切片 ------------------------------ */
function parseChapterRange(text) {
  const m = String(text || '').match(/第\s*(\d+)\s*[—–\-~至到]\s*(\d+)\s*章/);
  if (m) return { start: Number(m[1]), end: Number(m[2]) };
  const s = String(text || '').match(/第\s*(\d+)\s*章/);
  if (s) return { start: Number(s[1]), end: Number(s[1]) };
  return null;
}

function extractOutlineSlice(library, { curChNo = 0, volume = '' } = {}) {
  const outlines = (library || []).filter((l) => l && l.category === '大纲' && String(l.excerpt || '').trim());
  if (!outlines.length) return [];

  const slices = [];
  for (const item of outlines) {
    const raw = String(item.excerpt || '');
    // 如果总纲本身很短（<= 2500 字），直接整段带入
    if (raw.length <= 2500) {
      slices.push({ title: item.title, body: raw.trim() });
      continue;
    }

    const lines = raw.split(/\r?\n/);
    // 1) 定位当前卷范围（若有 ## 卷一 / 卷二 ...）
    const volHeads = [];
    for (let i = 0; i < lines.length; i++) {
      if (/^##\s+卷[一二三四五六七八九十\d]/.test(lines[i])) {
        volHeads.push({ line: i, text: lines[i].trim() });
      }
    }
    let volStart = 0;
    let volEnd = lines.length;
    if (volHeads.length) {
      const volNumMatch = String(volume || '').match(/第?\s*([一二三四五六七八九十\d]+)\s*卷|卷\s*([一二三四五六七八九十\d]+)/);
      const volKey = volNumMatch ? (volNumMatch[1] || volNumMatch[2]) : '';
      let pickedIdx = volKey ? volHeads.findIndex((v) => v.text.includes('卷' + volKey)) : 0;
      if (pickedIdx < 0) pickedIdx = 0;
      volStart = volHeads[pickedIdx].line;
      volEnd = pickedIdx + 1 < volHeads.length ? volHeads[pickedIdx + 1].line : lines.length;
    }

    const blocks = [];
    // 提取本卷标题 + 核心矛盾（简短锚点）
    if (volHeads.length) {
      const volTitle = lines[volStart].replace(/^#+\s*/, '').trim();
      let conflict = '';
      for (let i = volStart + 1; i < Math.min(volEnd, volStart + 25); i++) {
        if (/^###\s+核心矛盾/.test(lines[i])) {
          const buf = [];
          for (let j = i + 1; j < Math.min(volEnd, i + 8); j++) {
            if (/^#{2,4}\s/.test(lines[j])) break;
            if (lines[j].trim()) buf.push(lines[j].trim());
          }
          conflict = buf.join(' ').slice(0, 260);
          break;
        }
      }
      blocks.push(`【当前卷】${volTitle}${conflict ? '\n- 卷核心矛盾：' + conflict : ''}`);
    }

    // 2) 在当前卷范围内匹配 curChNo 所属的「阶段（###）」与「单元（**X-Y ...（第A—B章）**）」
    if (curChNo > 0) {
      let curStage = '';
      let matchedStageTask = '';
      const unitStarts = [];
      for (let i = volStart; i < volEnd; i++) {
        const line = lines[i].trim();
        if (/^###\s+阶段/.test(line)) {
          const rg = parseChapterRange(line);
          if (rg && curChNo >= rg.start && curChNo <= rg.end) {
            curStage = line.replace(/^#+\s*/, '').trim();
            for (let j = i + 1; j < Math.min(volEnd, i + 6); j++) {
              if (/^阶段任务/.test(lines[j].trim())) {
                matchedStageTask = lines[j].trim();
                break;
              }
            }
          }
        }
        if (/^\*\*\d+-\d+/.test(line) || /^####\s+/.test(line)) {
          const rg = parseChapterRange(line);
          if (rg) unitStarts.push({ line: i, title: line.replace(/^\*\*|\*\*$/g, '').replace(/^#+\s*/, '').trim(), rg });
        }
      }
      if (curStage) {
        blocks.push(`【所属阶段】${curStage}${matchedStageTask ? '\n' + matchedStageTask : ''}`);
      }
      const hitUnitIdx = unitStarts.findIndex((u) => curChNo >= u.rg.start && curChNo <= u.rg.end);
      if (hitUnitIdx >= 0) {
        const u = unitStarts[hitUnitIdx];
        const nextLine = hitUnitIdx + 1 < unitStarts.length ? unitStarts[hitUnitIdx + 1].line : volEnd;
        const unitBody = [];
        for (let i = u.line; i < nextLine; i++) {
          const t = lines[i].trim();
          if (i > u.line && /^#{2,3}\s/.test(t)) break;
          if (t) unitBody.push(t);
        }
        blocks.push(`【当前章所属大纲单元（第 ${curChNo} 章命中）】\n${unitBody.join('\n').slice(0, 1200)}`);
        // 如果本章正好处在本单元最后 2 章，顺带给一句下一单元标题与开头方向（防跑偏，不剧透写掉）
        if (u.rg.end - curChNo <= 1 && hitUnitIdx + 1 < unitStarts.length) {
          const nu = unitStarts[hitUnitIdx + 1];
          blocks.push(`【紧邻下一单元预告（仅供铺垫方向，勿抢写）】${nu.title}`);
        }
      }

      // 3) 若名场面池（S01-S24）有命中当前卷且当前章附近（±2章）的条目，摘出提醒
      const curVolLabel = volHeads.length ? (lines[volStart].match(/卷[一二三四五六七八九十\d]+/) || [''])[0] : '';
      const sceneHits = [];
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (!/^\|?\s*S\d+/.test(t)) continue;
        if (curVolLabel) {
          const rowVol = (t.match(/卷[一二三四五六七八九十\d]+/) || [''])[0];
          if (rowVol && rowVol !== curVolLabel) continue;
        }
        const rg = parseChapterRange(t);
        if (rg && curChNo >= rg.start - 1 && curChNo <= rg.end + 1) {
          sceneHits.push(t.replace(/^\|+|\|+$/g, '').trim());
        }
      }
      if (sceneHits.length) {
        blocks.push(`【总纲名场面锚点（本章附近）】\n${sceneHits.slice(0, 3).map((x) => '- ' + x).join('\n')}`);
      }
    }

    const body = blocks.join('\n\n').trim();
    if (body) {
      slices.push({ title: item.title, body: body.slice(0, 2200) });
    }
  }
  return slices;
}

/* ================================================================
 * 写作包瘦身预算（2026-12-24）
 * 目标：把「章节写作包」从 1.5—2.2 万字压到 ≤ 9 千字（token 约省一半）。
 * 原则：① 硬事实（细纲/上章快照/上章结尾/硬规则）零削弱；
 *      ② 常驻"以防万一"块（人物卡/设定/考据/总纲/记忆/账本）逐节设上限；
 *      ③ 全文超总预算时，按 prio 从低到高整节摘除（4 → 3 → 2），不挤掉硬约束；
 *      ④ 同章同数据指纹 5 分钟内复用（plan / write / review 共用一份）。
 * ================================================================ */
export const WRITE_CTX_BUDGET = {
  total: 16000,
  prevTail: 1100,
  snapshot: 1200,
  castMax: 8,
  castAppearance: 52,
  castPersonality: 76,
  castRelations: 84,
  castNotes: 60,
  castTags: 0,
  settingsMax: 3,
  settingChars: 420,
  outlineSliceChars: 1300,
  libMax: 2,
  libChars: 380,
  foreshadowMax: 4,
  foreshadowChars: 150,
  timelineChars: 420,
  hardFactChars: 460,
  ruleMemMax: 2,
  ruleMemChars: 260,
  styleSlice: 520,
};

const CTX_CACHE = new Map();
const CTX_CACHE_MAX = 32;
const CTX_CACHE_TTL = 15 * 60 * 1000; // 写入会即时清缓存（见下方 onDataRev），TTL 只兜底外部直接改库
// 跨章“大剧情资料块”缓存：默认每 5 章重建一次（env PACK_REFRESH_EVERY 可改 10），大剧情资料一改立刻重建
export function packGlobalRefreshEvery() {
  // 函数内读 env：dotenv.config() 在 ESM import 求值之后才执行，模块顶层读不到 .env
  return Math.max(1, Number(process.env.PACK_REFRESH_EVERY) || 5);
}
const GLOBAL_BLOCK_CACHE = new Map();
const GLOBAL_BLOCK_CACHE_MAX = 64;

// “大剧情指纹”：只看作品信息 + 人物/设定/时间线/伏笔/资料库/记忆的 updatedAt（不含章节正文/快照）
function globalSigOf(project, data) {
  let h = 5381;
  const mix = (x) => {
    const t = String(x == null ? '' : x);
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
  };
  mix(project && (project.id || project._id));
  mix(project && project.title);
  mix(project && project.volume);
  mix(project && project.logline);
  mix(project && project.updatedAt);
  for (const k of ['characters', 'settings', 'timeline', 'foreshadow', 'library', 'memory']) {
    const arr = (data && data[k]) || [];
    mix(k);
    mix(arr.length);
    for (const x of arr) {
      mix(x.updatedAt);
      mix(x.name || x.title || '');
    }
  }
  return h.toString(36);
}

function globalBucketOf(order) {
  const o = Number(order) > 0 ? Number(order) : 1;
  return Math.floor((o - 1) / packGlobalRefreshEvery());
}

// 写入失效：大剧情资料一改 → 立刻清全局资料块 + 单章缓存；只是章节有写 → 只清单章缓存（全局资料块跨章保留）
onDataRev((kind) => {
  CTX_CACHE.clear();
  if (kind !== 'chapters') GLOBAL_BLOCK_CACHE.clear();
});

export function clearWriteContextCache() {
  CTX_CACHE.clear();
  GLOBAL_BLOCK_CACHE.clear();
}

function clipStr(s, max) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (!max || t.length <= max) return t;
  return t.slice(0, Math.max(1, max - 1)) + '…';
}

// 头部 + 尾部一起保（用于「硬事实清单」这种越写越长的流水清单）
function clipHeadTail(s, max) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (!max || t.length <= max) return t;
  const cutAt = (str, idx) => {
    for (let k = idx; k >= Math.max(0, idx - 26); k--) if ('；。）：'.includes(str[k])) return k + 1;
    return idx;
  };
  const head = Math.floor(max * 0.64);
  const tail = Math.max(0, max - head - 1);
  const hEnd = cutAt(t, head);
  const tStart = t.length - tail;
  let tFrom = tStart;
  for (let k = tStart; k <= Math.min(t.length - 1, tStart + 26); k++) if ('；。）：'.includes(t[k])) { tFrom = k + 1; break; }
  return t.slice(0, hEnd) + '…' + (tail > 0 ? t.slice(tFrom) : '');
}

// 写作包缓存指纹：只混入"会影响结果"的字段，避免全量 JSON.stringify 600KB 正文
function ctxSignature(project, data, chapterId, extraText) {
  let h = 5381;
  const mix = (s) => {
    const t = String(s == null ? '' : s);
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
  };
  mix(project && (project.id || project._id));
  mix(chapterId);
  mix(extraText || '');
  for (const c of data.chapters || []) {
    mix(c.id);
    mix(c.updatedAt);
    mix(c.wordCount);
    mix(c.status);
    mix(c.outline ? String(c.outline).length : 0);
    mix(c.stateSnapshot && c.stateSnapshot.time);
  }
  for (const x of data.characters || []) { mix(x.name); mix(x.updatedAt); }
  for (const x of data.settings || []) { mix(x.updatedAt); }
  for (const x of data.foreshadow || []) { mix(x.updatedAt); }
  for (const x of data.memory || []) { mix(x.updatedAt); }
  for (const x of data.library || []) { mix(x.updatedAt); }
  return h.toString(36);
}

/* ================================================================
 * 大剧情资料块（相关设定 / 总纲切片 / 历史考据 / 伏笔 / 时间线 / 硬事实记忆）
 * 与具体章节的关系只体现在「按本章 hay 打分挑选」；供 buildChapterPack 跨章缓存复用。
 * ================================================================ */
function buildGlobalSections(G) {
  const B = WRITE_CTX_BUDGET;
  const { project, chapters, characters, settings, timeline, foreshadow, library, memory, hay, castHay, castNames, curChNo, idx, prevCh } = G;
  const secs = [];
  const addSec = (key, prio, text) => {
    const t = String(text == null ? '' : text).trim();
    if (t) secs.push({ key, prio, text: t });
  };
  /* 相关设定：主题词加权 + bigram 匹配，取最相关 ≤3 条 */
  const hayGrams = bigrams(hay + ' ' + castHay);
  const CORE_SETTING = /货币|物价|数据核对|行话|市井|技术攀爬/;
  const SETTING_TOPICS = [
    { re: /银子|银两|纹银|碎银|铜钱|贯|缗|绢帛|飞钱|成色|折色|丁银|兑换|银锭|军饷|发饷|均平/, kw: /银子成色|货币体系|白银的流向|货币|军饷|均平/, boost: 2.4 },
    { re: /物价|行情|工钱|月银|米价|售价|折价|算账|对账|账目|报价|本钱|利钱|粮价|盘库/, kw: /数据核对表|物价|粮草|后勤/, boost: 2.2 },
    { re: /长崎|平户|日本|荷兰|红毛|佛郎机|葡萄牙|澳门|澎湖|东番|赤崁|南洋|幕府|商馆|东印度/, kw: /海外势力版图/, boost: 2.2 },
    { re: /藩镇|节度使|长安|洛阳|广州|岭南|市舶|义军|草军|盐帮|坞堡|豪强|州县|招讨/, kw: /藩镇|唐末|地理|军制|市舶|盐帮|长安/, boost: 2.2 },
    { re: /帆|季风|航程|水手|舵|锚|船帮|海船|福船|夹板船|船板|舢板|潮汐/, kw: /航海、季风与船/, boost: 2.0 },
    { re: /行话|牙人|牙行|通事|分润|分红|股|字号/, kw: /行话|字号/, boost: 1.6 },
    { re: /精糖|精盐|白糖|玻璃|香皂|焦炭|高炉|炼铁|燧发|火炮|火器|火药|硝|硫磺|蒸汽|水泥|三合土|医棚|工坊|兵工|船坞|造[船炮]|铁匠|膛床/, kw: /技术攀爬|工艺|军工|医棚|水泥/, boost: 2.4 },
    { re: /借|债|利息|月息|典当|当票|本息|借券|均平债/, kw: /借贷|债/, boost: 1.6 },
    { re: /衙门|县衙|税|徭役|功名|生员|典史|书办|官吏|律法|大明律|唐律|军法/, kw: /一条鞭法|四民|律法|官制|制度/, boost: 1.3 },
    { re: /丧|出殡|棺材|暂厝|做七|灵位|守孝/, kw: /丧葬/, boost: 1.2 },
    { re: /市井|酒楼|酒肆|茶|米|吃|穿|街|集市|火头军/, kw: /市井生活|饮食|军营/, boost: 0.9 },
  ];
  const scored = settings
    .map((st) => {
      let score = 0;
      const title = String(st.title || '');
      for (const g of bigrams(title)) if (hayGrams.has(g)) score += 0.8;
      if (hay.includes(title)) score += 3;
      if (CORE_SETTING.test(title)) score += 0.4;
      for (const t of SETTING_TOPICS) if (t.re.test(hay) && t.kw.test(title)) score += t.boost;
      return { s: st, score };
    })
    .filter((x) => x.score >= 1.0)
    .sort((a, b) => b.score - a.score)
    .slice(0, B.settingsMax);
  if (scored.length) {
    const lines = ['## 相关设定与考据（只摘与本章最相关的条目，原文有节选）'];
    for (const { s } of scored) {
      lines.push(`### ${s.title}${s.category ? ' · ' + s.category : ''}`);
      lines.push(clipStr(s.content, B.settingChars));
    }
    addSec('settings', 4, lines.join('\n'));
  }

  /* 相关总纲切片（总字数 ≤ outlineSliceChars） */
  const outlineSlices = extractOutlineSlice(library, { curChNo, volume: project.volume || '' });
  if (outlineSlices.length) {
    const lines = ['## 相关总纲切片（从「大纲」按当前章号智能提取，严守本阶段定位、爽点兑付、史锚与伏笔方向）'];
    let used = 0;
    for (const sl of outlineSlices.slice(0, 2)) {
      const bodyStr = String(sl.body || '').trim();
      if (!bodyStr) continue;
      const room = B.outlineSliceChars - used;
      if (room < 180) break;
      const piece = bodyStr.length > room ? bodyStr.slice(0, room) + '…' : bodyStr;
      lines.push(`### [总纲] ${sl.title}`);
      lines.push(piece);
      used += piece.length;
    }
    addSec('outlineSlice', 2, lines.join('\n'));
  }

  /* 相关资料库考据：按关键词与标签动态联想，不锁死早章地域 */
  const libCandidates = library.filter((l) => l.category !== '大纲' && (l.excerpt || '').length <= 8000);
  const libScored = libCandidates
    .map((l) => {
      let score = 0;
      const title = String(l.title || '');
      const tags = String(l.tags || '');
      for (const g of bigrams(title)) if (hayGrams.has(g)) score += 1.2;
      for (const t of tags.split(/[,，、\s]+/).map((x) => x.trim()).filter((x) => x.length >= 2)) {
        if (hay.includes(t)) score += 3;
      }
      if (hay.includes(title.slice(0, 4))) score += 2;
      return { l, score };
    })
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, B.libMax);
  if (libScored.length) {
    const lines = ['## 相关历史考据（从「资料库」自动联想，严禁违背）'];
    for (const { l } of libScored) {
      lines.push(`### [${l.category || '资料'}] ${l.title}${l.source ? '（' + l.source + '）' : ''}`);
      lines.push(clipStr(l.excerpt, B.libChars));
    }
    addSec('library', 5, lines.join('\n'));
  }

  /* 相关伏笔 */
  const idxOf = new Map(chapters.map((c, i) => [c.id, i]));
  const fsHit = (foreshadow || []).filter((f) => {
    const p = idxOf.has(f.plantedChapter) ? idxOf.get(f.plantedChapter) : -99;
    const r = idxOf.has(f.payoffChapter) ? idxOf.get(f.payoffChapter) : 999;
    return (p >= idx - 1 && p <= idx + 2) || (r >= idx && r <= idx + 4) || hay.includes(String(f.title || '').slice(0, 4));
  });
  if (fsHit.length) {
    const lines = ['## 伏笔提醒（未到回收点绝不提前揭晓）'];
    for (const f of fsHit.slice(0, B.foreshadowMax)) {
      const fPlant = chTitle(chapters, f.plantedChapter) || String(f.plantedLabel || '').trim() || '未关联';
      const fPay = chTitle(chapters, f.payoffChapter) || String(f.payoffLabel || '').trim();
      lines.push(`- 《${f.title}》（${f.status}｜埋设：${fPlant}${fPay ? ' → 回收：' + fPay : ''}）：${clipStr(f.content, B.foreshadowChars)}`);
    }
    addSec('foreshadow', 3, lines.join('\n'));
  }

  /* 时间线锚点（动态解析跨朝代年号与任意公元年份，按本书 era 兜底，不再写死晚明 1622—1625） */
  const storyPrev = timeline.filter((x) => ['正文', '摘要'].includes(x.source) && x.chapterId && prevCh && x.chapterId === prevCh.id);
  const eraYears = [];
  const cnYr = (s) => {
    const map = { 元: 1, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17 };
    return map[s] || Number(s) || 0;
  };
  const ERA_BASE = {
    咸通: 859, 乾符: 873, 广明: 879, 中和: 880, 光启: 884, 文德: 887,
    万历: 1572, 泰昌: 1619, 天启: 1620, 崇祯: 1627, 顺治: 1643, 永历: 1646, 康熙: 1661,
  };
  for (const m of hay.matchAll(/(咸通|乾符|广明|中和|光启|文德|万历|泰昌|天启|崇祯|顺治|永历|康熙)(元|十[一二三四五六七]?|[一二三四五六七八九\d]+)年/g)) {
    const base = ERA_BASE[m[1]] || 0;
    const n = cnYr(m[2]);
    if (base && n) eraYears.push(base + n);
  }
  if (/弘光/.test(hay)) eraYears.push(1645);
  const extractAdYears = (str) => [...String(str || '').matchAll(/(?:^|[^\d])([6-9]\d{2}|1\d{3})(?:[^\d]|$)/g)].map((m) => Number(m[1]));
  const yearHits = [...new Set([...extractAdYears(hay), ...eraYears])];
  const projEraYears = extractAdYears(project && project.era);
  const fallbackYears = projEraYears.length ? [projEraYears[0], projEraYears[0] + 1, projEraYears[0] + 2] : [];
  const refYears = yearHits.length ? yearHits : fallbackYears;
  const hist = timeline.filter((x) => {
    if (['正文', '摘要'].includes(x.source)) return false;
    if (!refYears.length) return true;
    const txt = String(x.date || '') + ' ' + String(x.title || '');
    const yrs = extractAdYears(txt);
    for (const m of txt.matchAll(/(咸通|乾符|广明|中和|光启|文德|万历|泰昌|天启|崇祯|顺治|永历|康熙)(元|十[一二三四五六七]?|[一二三四五六七八九\d]+)年/g)) {
      const base = ERA_BASE[m[1]] || 0;
      const n = cnYr(m[2]);
      if (base && n) yrs.push(base + n);
    }
    return yrs.some((y) => refYears.some((ry) => Math.abs(y - ry) <= 1));
  });
  if (storyPrev.length || hist.length) {
    const lines = ['## 时间线锚点（史实是硬边界；故事线是上一章已发生的事）'];
    let used = 0;
    const pushLine = (t) => {
      if (used >= B.timelineChars) return;
      const s = clipStr(t, 96);
      lines.push(s);
      used += s.length;
    };
    for (const x of hist.slice(0, 4)) pushLine(`- [史实 ${x.date || ''}] ${x.title}${x.content ? '：' + clipStr(x.content, 56) : ''}`);
    for (const x of storyPrev.slice(0, 5)) pushLine(`- [上一章已发生 ${x.date || ''}${x.place ? ' · ' + x.place : ''}] ${x.title}`);
    addSec('timeline', 4, lines.join('\n'));
  }

  /* 硬事实清单 + 相关剧情决策记忆（按与本章文本的相关度动态挑选，不硬编码排除） */
  {
    const hardFactMem = memory.filter((m) => /硬事实|清单/.test(String(m.title || '')));
    const ruleMem = memory
      .filter((m) => m.type === '剧情决策')
      .map((m) => {
        let sc = /红线/.test(String(m.title || '') + String(m.tags || '')) ? 1.5 : 0.5;
        for (const g of bigrams(String(m.title || '') + ' ' + String(m.tags || ''))) if (hayGrams.has(g)) sc += 0.6;
        return { m, sc };
      })
      .sort((a, b) => b.sc - a.sc)
      .map((x) => x.m);
    const picked = [
      ...hardFactMem.slice(0, 1).map((m) => ({ m, text: clipHeadTail(m.content, B.hardFactChars) })),
      ...ruleMem.slice(0, B.ruleMemMax).map((m) => ({ m, text: clipStr(m.content, B.ruleMemChars) })),
    ];
    if (picked.length) {
      const lines = ['## 剧情决策与硬事实记忆（与上一章快照/结尾原文冲突时，以快照与结尾原文为准）'];
      for (const { m, text } of picked) lines.push(`- [${m.type}] ${m.title}：${text}`);
      addSec('ruleMem', 3, lines.join('\n'));
    }
  }

  return {
    secs,
    stats: {
      settingsPicked: scored.length,
      outlineSlicesCount: outlineSlices.length,
      libCardsCount: libScored.length,
      foreshadowCount: fsHit.length,
    },
  };
}

export function buildChapterPack(project, data, { chapterId = '', extraText = '' } = {}) {
  const chapters = data.chapters || [];
  const characters = data.characters || [];
  const settings = data.settings || [];
  const timeline = data.timeline || [];
  const foreshadow = data.foreshadow || [];
  const library = data.library || [];
  const memory = data.memory || [];
  const idx = chapters.findIndex((x) => x.id === chapterId);
  const ch = idx >= 0 ? chapters[idx] : null;
  const prevCh = idx > 0 ? chapters[idx - 1] : null;
  const nextCh = idx >= 0 && idx < chapters.length - 1 ? chapters[idx + 1] : null;

  // 同章同指纹 5 分钟内直接复用，避免 plan / write / review 反复装配
  const sig = ctxSignature(project, data, chapterId, extraText);
  const now = Date.now();
  const hit = CTX_CACHE.get(sig);
  if (hit && now - hit.at < CTX_CACHE_TTL) return hit.pack;

  const B = WRITE_CTX_BUDGET;
  const prevBody = prevCh ? String(prevCh.content || '').trim() : '';
  const prevTail = prevBody ? (prevBody.length > B.prevTail ? '……' + prevBody.slice(-B.prevTail) : prevBody) : '';
  // hay 不含 extraText：extraText 只进 BM25 召回查询 → 同一章的 system 前缀稳定，可命中模型前缀缓存
  const hay = [ch && ch.outline, ch && ch.summary, prevTail, nextCh && nextCh.outline].filter(Boolean).join('\n');

  const secs = [];
  const addSec = (key, prio, text) => {
    const t = String(text == null ? '' : text).trim();
    if (t) secs.push({ key, prio, text: t });
  };

  /* 0. 头部 */
  addSec(
    'head',
    0,
    [
      `# 章节写作包 · 《${project.title}》${project.volume ? ' ' + project.volume : ''}${project.era ? '（' + project.era + '）' : ''}`,
      project.logline ? `- 全书梗概：${clipStr(project.logline, 240)}` : '',
      '> 本包只含写这一章真正需要的资料；一切人物、数字、期限、地点、谁知道什么都以本包与细纲为准，不得自行改动或新造。',
    ]
      .filter(Boolean)
      .join('\n')
  );

  /* 一、本章细纲 */
  {
    const lines = ['## 一、本章细纲（本章必须演完的内容）'];
    if (ch) {
      lines.push(`- 章节：${ch.title}（第 ${idx + 1} / ${chapters.length} 章 · ${ch.status || '草稿'} · 当前 ${countWords(ch.content)} 字）`);
      lines.push(String(ch.outline || ch.summary || '（无细纲，请严格按上一章结尾与下一章边界推进）').trim());
    } else lines.push('（未指定章节）');
    addSec('outline', 0, lines.join('\n'));
  }

  /* 二、下一章边界 */
  if (nextCh) {
    addSec(
      'next',
      1,
      `## 二、下一章边界（只用来防止抢写；本章绝不能写掉它的核心事件）\n下一章：${nextCh.title}\n${clipStr(nextCh.outline || nextCh.summary || '（无）', 220)}`
    );
  }

  /* 上一章结构化状态快照（压缩后仍为硬约束） */
  const prevSnap = prevCh && prevCh.stateSnapshot && typeof prevCh.stateSnapshot === 'object' ? prevCh.stateSnapshot : null;
  if (prevSnap) {
    addSec('snapshot', 0, `## 上一章结束时的结构化事实快照（硬约束：不得违背）\n${formatStateSnapshot(prevSnap, { compact: true, maxChars: B.snapshot })}`);
  }

  /* 三、上一章结尾原文 */
  {
    const lines = ['## 三、上一章结尾原文（必须无缝承接；上一章没发生的事不能当已发生）'];
    if (prevCh) {
      lines.push(`上一章：${prevCh.title}（${countWords(prevCh.content)} 字）`);
      lines.push('<<<上一章结尾开始>>>');
      lines.push(prevTail || `（上一章无正文，仅有细纲：${clipStr(prevCh.outline || prevCh.summary || '无', 300)}）`);
      lines.push('<<<上一章结尾结束>>>');
    } else lines.push('（这是全书第一章，无上一章）');
    addSec('prevTail', 0, lines.join('\n'));
  }

  /* 出场人物卡（细纲点名 + 主角 + 本章/上章出场优先，最多 6 人，每人截到 ~150 字） */
  const curTitle = ch ? String(ch.title || '') : '';
  const curSum = ch ? String(ch.outline || ch.summary || '') : '';
  const chNoM = curTitle.match(/^第\s*(\d+)\s*章/);
  const curChNo = chNoM ? Number(chNoM[1]) : idx >= 0 ? idx + 1 : 0;
  const explicitTagM = curSum.match(/【本章人物[：:]([^】]+)】/);
  const explicitNames = explicitTagM
    ? explicitTagM[1]
        .split(/[、,，/；;\s]+/)
        .map((s) => s.replace(/（[^）]*）|\([^)]*\)/g, '').trim())
        .filter(Boolean)
    : [];
  const volNumMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
  const curVolM = String((project && project.volume) || '').match(/卷([一二三四五六\d])/);
  const curVolNo = curVolM ? volNumMap[curVolM[1]] || Number(curVolM[1]) || 1 : 1;
  const parseFirstChNo = (fc) => {
    const s = String(fc || '');
    const vm = s.match(/卷([一二三四五六\d])/);
    const targetVol = vm ? volNumMap[vm[1]] || Number(vm[1]) || 0 : 0;
    const laterVol = targetVol > curVolNo;
    if (/不可出场/.test(s) || (laterVol && !/^第\s*\d+\s*章/.test(s)))
      return { v1No: null, blocked: /不可出场/.test(s), laterVol, mentionOnly: /被提及|仅提及|襁褓/.test(s) };
    const m = s.match(/第\s*(\d+)\s*章/);
    return { v1No: m ? Number(m[1]) : null, blocked: /不可出场/.test(s), laterVol, mentionOnly: /被提及|仅提及|襁褓/.test(s) };
  };

  const castScored = [];
  const holdBack = [];
  // 上一章快照里出现的人物也算“上章在场”（长章只截末尾 1000 字会漏掉前半场出场的人）
  const prevSnapNames = prevSnap && Array.isArray(prevSnap.characters)
    ? prevSnap.characters.map((x) => String((x && x.name) || '').trim()).filter(Boolean)
    : [];
  for (const c of characters) {
    const names = [c.name, ...String(c.alias || '').split(/[\/、,，；;\s]+/)]
      .map((n) => String(n || '').replace(/（[^）]*）|\([^)]*\)/g, '').trim())
      .filter((n) => n.length >= 2);
    const isMain = /主角/.test(String(c.role || ''));
    const inExplicit = explicitNames.some((en) => names.some((n) => n === en || n.includes(en) || en.includes(n)));
    const inCur = names.some((n) => curTitle.includes(n) || curSum.includes(n) || String(extraText || '').includes(n));
    const inPrev = names.some((n) => prevTail.includes(n) || prevSnapNames.includes(n));
    const meta = parseFirstChNo(c.firstChapter);
    const isDebut = curChNo > 0 && meta.v1No === curChNo;
    const isSoon = curChNo > 0 && meta.v1No && curChNo < meta.v1No;

    if (meta.blocked) {
      if (inCur || inExplicit) holdBack.push(`${c.name}（史实铁律：不可正面出场，仅可提及）`);
      continue;
    }
    if (meta.laterVol && !inExplicit) {
      if (inCur) holdBack.push(`${c.name}（首次登场在${c.firstChapter}，本章仅可远景提及，不得提前现身）`);
      continue;
    }
    if (isSoon && !inExplicit && !inCur && !inPrev) {
      continue;
    }

    let score = 0;
    if (isMain) score += 100;
    if (inExplicit) score += 60;
    if (isDebut) score += 50;
    if (inCur) score += 30;
    if (inPrev) score += 10;
    if (score > 0) {
      castScored.push({ c, score, debut: isDebut, mentionOnly: meta.mentionOnly && curChNo <= (meta.v1No || 999) });
    }
  }
  castScored.sort((a, b) => b.score - a.score);
  const cast = castScored.slice(0, B.castMax);

  {
    const lines = ['## 本章出场人物卡（按本章细纲与登场章次自动调度，口吻/年龄/身份/关系必须严格对齐）'];
    if (explicitNames.length) lines.push(`- 细纲指定本章人物：${explicitNames.join('、')}`);
    if (cast.length) {
      for (const { c: x, debut, mentionOnly } of cast) {
        const flag = mentionOnly ? ' · 仅可提及' : debut ? ' · 本章首次登场' : '';
        const aliasShort = String(x.alias || '').split(/[\/、,，]/)[0].trim();
        lines.push(`### ${x.name}${aliasShort ? '（' + clipStr(aliasShort, 10) + '）' : ''}［${clipStr(x.role || '身份待定', 16)}${x.age ? ' · ' + x.age + ' 岁' : ''} · ${x.status || '在场'}${flag}］`);
        if (x.camp) lines.push(`- 阵营：${clipStr(x.camp, 18)}`);
        if (x.appearance) lines.push(`- 外貌：${clipStr(x.appearance, B.castAppearance)}`);
        if (x.personality) lines.push(`- 性格：${clipStr(x.personality, B.castPersonality)}`);
        if (x.relations) lines.push(`- 关系：${clipStr(String(x.relations).replace(/\n/g, '；'), B.castRelations)}`);
        if (x.tags && B.castTags) lines.push(`- 标签：${clipStr(x.tags, B.castTags)}`);
        if (x.notes) lines.push(`- 备注：${clipStr(x.notes, B.castNotes)}`);
      }
      if (holdBack.length) {
        lines.push('', '**出场禁令（严格执行）**：');
        for (const h of holdBack.slice(0, 4)) lines.push(`- ${h}`);
      }
      lines.push('（细纲里点名的次要角色如未建档，可按细纲写，但不得给他们编造重要背景或改变身份；未到登场章次的人物绝不可提前强行出场。）');
    } else {
      lines.push('（本章无已建档出场人物；按细纲写，不得新造重要人物。）');
    }
    addSec('cast', 0, lines.join('\n'));
  }

  /* 大剧情资料块：按本章精准匹配并做单章指纹缓存（不再跨 5 章混用他章总纲切片/伏笔/时间线） */
  const globalSig = globalSigOf(project, data);
  const refreshEvery = 1;
  const anchorOrder = curChNo || 1;
  const castHay = cast.map(({ c: x }) => (x.name || '') + (x.role || '')).join(' ');
  const castNames = cast.map(({ c: x }) => x.name).filter(Boolean);
  const gKey = `${globalSig}|ch:${curChNo || idx}`;
  let gBlock = GLOBAL_BLOCK_CACHE.get(gKey);
  let globalHit = false;
  if (gBlock) {
    globalHit = true;
  } else {
    gBlock = buildGlobalSections({ project, chapters, characters, settings, timeline, foreshadow, library, memory, hay, castHay, castNames, curChNo, idx, prevCh });
    gBlock.at = now;
    if (GLOBAL_BLOCK_CACHE.size >= GLOBAL_BLOCK_CACHE_MAX) GLOBAL_BLOCK_CACHE.delete(GLOBAL_BLOCK_CACHE.keys().next().value);
    GLOBAL_BLOCK_CACHE.set(gKey, gBlock);
  }
  for (const gs of gBlock.secs) secs.push({ key: gs.key, prio: gs.prio, text: gs.text });
  const { settingsPicked, outlineSlicesCount, libCardsCount, foreshadowCount } = gBlock.stats;

  /* 三层分层长记忆 + 跨章 BM25 精准召回 + 时序实体状态账本 */
  const queryForRecall = [ch && ch.title, ch && ch.outline, ch && ch.summary, extraText, castNames.join(' ')].filter(Boolean).join('\n');
  const layeredMem = buildLayeredMemoryBlock({
    chapters,
    characters,
    memory,
    currentIdx: idx,
    queryText: queryForRecall,
    castNames,
    hasPrevSnapshot: !!prevSnap,
  });
  if (layeredMem.text) addSec('layered', 1, layeredMem.text);

  /* 硬事实与算术规则（固定，不动） */
  {
    const arithmeticText = [ch && (ch.outline || ch.summary), prevCh && (prevCh.outline || prevCh.summary), extraText].filter(Boolean).join('\n');
    const arithmeticHints = extractArithmeticHints(arithmeticText);
    const lines = [
      '## 硬事实与算术规则（必须遵守）',
      '- 银钱换算（如无本书另行设定）：1 两 = 10 钱 = 100 分 = 1000 文。',
      '- **严禁现场心算编精确数字**：钱数、物价、人数、期限、时辰一律以本章细纲、上一章事实快照和上一章结尾原文为准；如出现下方代码预计算结果，以预计算为准。细纲没给精确数字的，宁可用模糊说法（"几十文""几钱银子"），绝不乱编精确数字。',
      '- 上一章没做过的事（拿钱、见人、答应条件、说过的话）不能当成已发生；上一章做过的事不能写反。人物“谁知道什么”严格按上一章快照与结尾来。',
      '- 只写细纲给的事件与人物；不新增会推动主线的重要人物、新地名、新设定。日常小人物可点一笔带过。',
    ];
    if (arithmeticHints.length) lines.push('- 【代码预计算核对】', ...arithmeticHints.map((h) => `  · ${h}`));
    addSec('hardRules', 0, lines.join('\n'));
  }

  /* 文风标杆切片（1 段，≤520 字） */
  const styleProfile = buildStyleProfile(chapters, { excludeId: chapterId, sampleChars: B.styleSlice });
  if (styleProfile && styleProfile.exemplar) {
    addSec(
      'style',
      5,
      [
        '## 文风标杆切片（只学节奏、对话接茬、烟火质感与长短段呼吸，禁止照抄其中句子、人名、物件和情节）',
        '<<<标杆名场面开始>>>',
        styleProfile.exemplar,
        '<<<标杆名场面结束>>>',
      ].join('\n')
    );
  }

  /* 总预算守卫：超了就从 prio 4 → 3 → 2 整节摘除（prio 0 的硬约束永不摘） */
  const totalOf = () => secs.reduce((a, s) => a + (s.dropped ? 0 : s.text.length + 2), 0);
  const dropped = [];
  if (totalOf() > B.total) {
    const order = secs.map((s, i) => ({ i, prio: s.prio })).sort((a, b) => b.prio - a.prio || b.i - a.i);
    for (const { i } of order) {
      if (totalOf() <= B.total) break;
      if (secs[i].prio <= 0 || secs[i].dropped) continue;
      secs[i].dropped = true;
      dropped.push(secs[i].key);
    }
  }
  const kept = secs.filter((s) => !s.dropped);
  const sections = kept.map((s) => {
    const firstLine = String(s.text || '').split('\n')[0] || '';
    return {
      key: s.key,
      title: firstLine.replace(/^#+\s*/, '').slice(0, 60),
      priority: s.prio,
      chars: s.text.length,
      text: s.text,
    };
  });
  const text = sections.map((s) => s.text).join('\n\n');

  const budget = {
    limit: B.total,
    chars: text.length,
    dropped,
    sections: sections.map((s) => `${s.key}:${s.chars}`),
  };
  const memoryMeta = {
    ...layeredMem.meta,
    outlineSlicesCount,
    libCardsCount,
    budget,
  };
  const lm = layeredMem.meta || {};
  const pack = {
    chapterId,
    title: ch ? String(ch.title || '') : '',
    order: idx >= 0 ? idx + 1 : 0,
    total: chapters.length,
    prevTitle: prevCh ? String(prevCh.title || '') : '',
    nextTitle: nextCh ? String(nextCh.title || '') : '',
    budget: { limit: B.total, chars: text.length, dropped },
    sections,
    stats: {
      castCount: cast.length,
      settingsPicked,
      libCardsCount,
      outlineSlicesCount,
      foreshadowCount,
      recalled: lm.recalledCount != null ? lm.recalledCount : Array.isArray(lm.recalled) ? lm.recalled.length : lm.recalled || 0,
      hasLedger: !!lm.hasLedger,
    },
    cache: {
      refreshEvery,
      bucket: curChNo || 1,
      anchorOrder,
      rangeFrom: anchorOrder,
      rangeTo: anchorOrder,
      globalHit,
      globalBuiltAt: gBlock.at || now,
      globalSig,
    },
    memoryMeta,
    text,
  };
  if (CTX_CACHE.size >= CTX_CACHE_MAX) CTX_CACHE.delete(CTX_CACHE.keys().next().value);
  CTX_CACHE.set(sig, { pack, at: now });
  return pack;
}

// 把数据包里的 sections 按原顺序拼成喂给模型的纯文本（与旧 buildWriteContext 输出逐字一致）
export function renderPackText(pack) {
  if (!pack) return '';
  if (Array.isArray(pack.sections) && pack.sections.length) return pack.sections.map((s) => s.text).join('\n\n');
  return String(pack.text || '');
}

// 老接口薄包装：{ text, memoryMeta } 形状保持不变，老调用零改动
export function buildWriteContextWithMeta(project, data, opts = {}) {
  const pack = buildChapterPack(project, data, opts);
  return { text: renderPackText(pack), memoryMeta: pack.memoryMeta };
}

export function buildWriteContext(project, data, opts = {}) {
  return renderPackText(buildChapterPack(project, data, opts));
}

/* ------------------------------ 结构化状态快照格式化 ------------------------------ */
export function formatStateSnapshot(snap, opts = {}) {
  if (!snap || typeof snap !== 'object') return '（无快照）';
  const compact = !!(opts && opts.compact);
  const maxChars = Number((opts && opts.maxChars) || 0);
  const clips = (s, n) => {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    if (!n || t.length <= n) return t;
    return t.slice(0, n - 1) + '…';
  };
  const lines = [];
  if (snap.time) lines.push(`- 时间地点：${clips(snap.time, 48)}${snap.location ? '｜' + clips(snap.location, 30) : ''}`);
  // 最影响下一章承接的信息放最前，避免整体字数截断时先把章末局面/未结事项砍掉
  if (snap.summaryDelta) lines.push(`- 局面变化：${clips(snap.summaryDelta, compact ? 180 : 999)}`);
  if (Array.isArray(snap.openCommitments) && snap.openCommitments.length) {
    const arr = snap.openCommitments.slice(0, compact ? 6 : 99).map((x) => clips(x, compact ? 60 : 999));
    lines.push(`- 未结约定/期限：${arr.join('；')}`);
  }
  if (Array.isArray(snap.characters) && snap.characters.length) {
    lines.push('- 人物状态与认知：');
    for (const c of snap.characters.slice(0, compact ? 8 : 12)) {
      if (!c || !c.name) continue;
      const bits = [
        c.status ? `状态:${clips(c.status, 10)}` : '',
        c.location ? `位置:${clips(c.location, compact ? 14 : 999)}` : '',
        c.injuries && c.injuries !== '无' ? `伤:${clips(c.injuries, 16)}` : '',
        c.knows ? `知:${clips(c.knows, compact ? 58 : 999)}` : '',
        c.wants ? `急:${clips(c.wants, compact ? 24 : 999)}` : '',
      ].filter(Boolean);
      if (bits.length) lines.push(`  · ${c.name}｜${bits.join(' / ')}`);
    }
  }
  if (snap.cashOnHand) lines.push(`- 手头银钱：${clips(snap.cashOnHand, compact ? 70 : 999)}`);
  // 资源账 & 固定口径（2026-12-31 新增：防止库存/欠饷月数/发薪月数/干股比例跨章漂移）
  if (Array.isArray(snap.resources) && snap.resources.length) {
    const arr = snap.resources.slice(0, compact ? 6 : 99).map((x) => clips(x, compact ? 40 : 999));
    lines.push(`- 资源余额（只可在此基准上加减，新增须交代来源）：${arr.join('；')}`);
  }
  if (Array.isArray(snap.ledgerFigures) && snap.ledgerFigures.length) {
    const arr = snap.ledgerFigures.slice(0, compact ? 5 : 99).map((x) => clips(x, compact ? 46 : 999));
    lines.push(`- 固定口径/累计数（写前先核）：${arr.join('；')}`);
  }
  if (Array.isArray(snap.debts) && snap.debts.length) {
    const arr = compact ? snap.debts.slice(0, 4).map((x) => clips(x, 56)) : snap.debts;
    lines.push(`- 债务期限：${arr.join('；')}`);
  }
  if (Array.isArray(snap.keyItems) && snap.keyItems.length) {
    const arr = snap.keyItems.slice(0, compact ? 7 : 99).map((x) => clips(x, compact ? 28 : 999));
    lines.push(`- 关键物件：${arr.join('；')}`);
  }
  if (Array.isArray(snap.assetsOrProgress) && snap.assetsOrProgress.length) {
    const arr = snap.assetsOrProgress.slice(0, compact ? 4 : 99).map((x) => clips(x, compact ? 46 : 999));
    lines.push(`- 据点/船队/工坊/兵力进展：${arr.join('；')}`);
  }
  let out = lines.join('\n') || JSON.stringify(snap);
  if (maxChars && out.length > maxChars) {
    const cut = out.slice(0, maxChars - 1);
    const nl = cut.lastIndexOf('\n');
    out = (nl > maxChars * 0.55 ? cut.slice(0, nl) : cut) + '…';
  }
  return out;
}

/* ------------------------------ 动态利率/复利预计算（避免硬编码冲突） ------------------------------ */
const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function parseCnOrNum(raw) {
  const s = String(raw || '').trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    const tens = a ? (CN_DIGIT[a] ?? 1) : 1;
    const ones = b ? (CN_DIGIT[b] ?? 0) : 0;
    return tens * 10 + ones;
  }
  return CN_DIGIT[s] ?? NaN;
}

export function extractArithmeticHints(text) {
  const src = String(text || '');
  const hints = [];
  // 检测同一份上下文里是否出现了互相冲突的月息写法（例如五分 vs 九分）
  const rateMatches = [...src.matchAll(/月息\s*([一二三四五六七八九十\d.]+)\s*分/g)].map((m) => ({
    raw: m[1],
    val: parseCnOrNum(m[1]),
  })).filter((x) => Number.isFinite(x.val) && x.val > 0 && x.val < 100);
  const uniqRates = [...new Set(rateMatches.map((x) => x.val))];
  if (uniqRates.length > 1) {
    hints.push(`⚠ 检测到上下文中出现多种月息数值（${uniqRates.map((r) => `${r}分`).join(' vs ')}），请严格以「本章细纲」为准，并在本章内保持完全一致！`);
  }
  // 如果同时出现本金（两）+ 月息（分）+ 月数，自动由 JS 计算单利/复利供参考
  const prinM = src.match(/本金\s*([一二三四五六七八九十\d.]+)\s*两/);
  const monM = src.match(/([一二三四五六七八九十\d]+)\s*个?月/);
  if (prinM && uniqRates.length && monM) {
    const P = parseCnOrNum(prinM[1]);
    const months = parseCnOrNum(monM[1]);
    if (Number.isFinite(P) && Number.isFinite(months) && P > 0 && months > 0 && months <= 60) {
      for (const r of uniqRates) {
        const rate = r / 100;
        const simple = P * (1 + rate * months);
        const compound = P * Math.pow(1 + rate, months);
        hints.push(`本金 ${P} 两、月息 ${r} 分、${months} 个月：单利本息 = ${simple.toFixed(2)} 两；按月复利本息 = ${compound.toFixed(3)} 两（利息 ${(compound - P).toFixed(3)} 两）。`);
      }
    }
  }
  return hints;
}
