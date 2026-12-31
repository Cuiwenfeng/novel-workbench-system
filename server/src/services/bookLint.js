// 全书级防御性巡检（零 AI Token）：跨章复述、习惯性模板词、超长句、相对/累计时间短语
// 背景：2026-12-31《穿成黄巢》全书审稿暴露的 9 类硬伤（盐产账算错、长安三十六坊、欠饷 6/7 月打架、
// 米价倍数、发薪十八/三十个月、系统商城越界、干股半厘算不平、招兵榜整段跨章复抄、彭泽「两月前」），
// 根因之一就是旧 lint 只查“单章内重复”、没有跨章查重与习惯词/长句统计。本模块把这类检查做成确定性能力。

// 1) 跨章复述：把章节正文去掉标点/空白/符号后，按 ≥18 个连续汉字（含数字字母）做跨章比对（阈值 18：既抓得整段复述，又不误伤配方/条款的正常复述）
export function normalizeForRepeat(text) {
  return String(text == null ? '' : text)
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '')
    .toLowerCase();
}

function pickText(raw) {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') return String(raw.content || raw.text || '');
  return '';
}

function pickLabel(raw, fallback) {
  if (raw && typeof raw === 'object') return String(raw.title || raw.label || fallback || '');
  return fallback || '';
}

// 全书章节（[{order,title,content}]）→ 跨章复述清单（按较长片段优先，去重）
export function findCrossChapterRepeats(chapters, { minLen = 18, maxReport = 20 } = {}) {
  const list = Array.isArray(chapters) ? chapters : [];
  const norm = list.map((c) => normalizeForRepeat(c && (c.content || c.text)));
  const seen = new Map(); // ngram -> { idx, pos }
  const found = [];
  for (let i = 0; i < list.length; i++) {
    const s = norm[i];
    if (!s || s.length < minLen) continue;
    let j = 0;
    while (j + minLen <= s.length) {
      const g = s.slice(j, j + minLen);
      const hit = seen.get(g);
      if (hit && hit.idx !== i) {
        const prevS = norm[hit.idx];
        let p = hit.pos;
        let q = j;
        while (p < prevS.length && q < s.length && prevS[p] === s[q]) {
          p++;
          q++;
        }
        const L = Math.min(p - hit.pos, q - j);
        if (L >= minLen) {
          found.push({
            length: L,
            text: s.slice(j, j + Math.min(L, 90)),
            first: { order: list[hit.idx].order ?? hit.idx + 1, title: list[hit.idx].title || '' },
            later: { order: list[i].order ?? i + 1, title: list[i].title || '' },
          });
          j += Math.max(1, L - minLen + 1);
          continue;
        }
      }
      if (!hit) seen.set(g, { idx: i, pos: j });
      j++;
    }
  }
  const uniq = [];
  for (const r of found.sort((a, b) => b.length - a.length)) {
    if (uniq.some((u) => u.text.includes(r.text) || r.text.includes(u.text))) continue;
    uniq.push(r);
    if (uniq.length >= maxReport) break;
  }
  return uniq;
}

// 单章 vs 前文若干章（PATCH 保存/审稿即时提示用；只比对传入的前文章节，避免全库 O(n²)）
export function crossRepeatHits(text, prevTexts, { minLen = 18, maxHits = 3 } = {}) {
  const cur = normalizeForRepeat(text);
  const prevs = (Array.isArray(prevTexts) ? prevTexts : []).map((raw, i) => ({
    norm: normalizeForRepeat(pickText(raw)),
    label: pickLabel(raw, `前文${i + 1}`),
  })).filter((x) => x.norm.length >= minLen);
  if (!cur || cur.length < minLen || !prevs.length) return [];

  const seen = new Map();
  for (let pi = 0; pi < prevs.length; pi++) {
    const p = prevs[pi].norm;
    for (let i = 0; i + minLen <= p.length; i++) {
      const g = p.slice(i, i + minLen);
      if (!seen.has(g)) seen.set(g, { pi, pos: i });
    }
  }
  const found = [];
  let j = 0;
  while (j + minLen <= cur.length) {
    const g = cur.slice(j, j + minLen);
    const hit = seen.get(g);
    if (hit) {
      const prevS = prevs[hit.pi].norm;
      let p = hit.pos;
      let q = j;
      while (p < prevS.length && q < cur.length && prevS[p] === cur[q]) {
        p++;
        q++;
      }
      const L = q - j;
      if (L >= minLen) {
        found.push({ length: L, text: cur.slice(j, j + Math.min(L, 90)), prevLabel: prevs[hit.pi].label });
        j += Math.max(1, L - minLen + 1);
        continue;
      }
    }
    j++;
  }
  found.sort((a, b) => b.length - a.length);
  return found.slice(0, maxHits);
}

// 2) 习惯性模板词（作者级口头禅）：用来抓「骤然/瞬间/猛地/滚烫/咧嘴/话音未落」这类全书高频、单章偶发的词
export const TIC_WORDS = [
  '骤然', '瞬间', '猛地', '顿时', '刹那', '咧嘴', '话音未落', '滚烫', '硬生生', '沉甸甸',
  '空气里', '嗤笑', '冷笑', '狞笑', '铁青', '眸光', '死死', '直勾勾',
];

export function countTics(text, words = TIC_WORDS) {
  const src = String(text == null ? '' : text);
  const counts = {};
  for (const w of words) {
    const n = src.split(w).length - 1;
    if (n > 0) counts[w] = n;
  }
  return counts;
}

// 3) 超长句（≥ minLen 字且中间没有句末停顿，番茄手机阅读不友好）
export function splitSentences(text) {
  return String(text == null ? '' : text)
    .split(/[。！？!?…\n]+/)
    .map((s) => s.replace(/[“”‘’"'「」『』（）()\s]/g, ''))
    .filter(Boolean);
}

export function longSentences(text, minLen = 75) {
  const sents = splitSentences(text);
  const long = sents.filter((s) => s.length >= minLen);
  long.sort((a, b) => b.length - a.length);
  return {
    total: sents.length,
    count: long.length,
    ratio: sents.length ? long.length / sents.length : 0,
    longest: long.length ? long[0].length : 0,
    samples: long.slice(0, 3).map((s) => s.slice(0, 42)),
  };
}

// 4) 相对/累计时间短语（不直接判错，交给审稿/人工按「故事日期 + 事件章」反推核对）
const QTY = '[零〇一二三四五六七八九十百两半几数多\\d]+';
const REL_PAST_RE = new RegExp(`${QTY}\\s*(?:个)?多?(?:来)?(?:月|年|载|天|日)\\s*(?:前|之前|以前)`, 'g');
const CUMULATIVE_RE = new RegExp(
  `(?:连续|累计|整整|一共|总共|共|足有|将近|近|已满|满)\\s*${QTY}\\s*(?:个)?多?\\s*(?:月|年|载)`,
  'g'
);

export function findRelativeTimePhrases(text, max = 10) {
  const src = String(text == null ? '' : text);
  const out = new Set();
  for (const re of [REL_PAST_RE, CUMULATIVE_RE]) {
    for (const m of src.matchAll(re)) {
      const t = String(m[0]).replace(/\s+/g, '');
      if (t.length >= 2) out.add(t);
      if (out.size >= max) return [...out];
    }
  }
  return [...out];
}

// 5) 全书巡检汇总（纯函数，不依赖 mongoose / AI；供 /audit 路由与 CLI 共用）
export function runBookLint({ project, chapters, style } = {}) {
  const chs = (Array.isArray(chapters) ? chapters : []).map((c, i) => ({
    order: c.order ?? i + 1,
    title: c.title || '',
    status: c.status || '',
    content: c.content || '',
    outline: c.outline || '',
    summary: c.summary || '',
    stateSnapshot: c.stateSnapshot || null,
  }));
  const totalWords = chs.reduce((s, c) => s + String(c.content || '').replace(/\s+/g, '').length, 0);
  const crossRepeats = findCrossChapterRepeats(chs, { minLen: 18 });

  // 模板词：全书词频 + 每章峰值
  const ticTotals = {};
  const ticWorst = {}; // word -> { order, title, count }
  for (const c of chs) {
    const counts = countTics(c.content);
    for (const [w, n] of Object.entries(counts)) {
      ticTotals[w] = (ticTotals[w] || 0) + n;
      if (!ticWorst[w] || n > ticWorst[w].count) ticWorst[w] = { order: c.order, title: c.title, count: n };
    }
  }
  const tics = Object.entries(ticTotals)
    .map(([word, count]) => ({
      word,
      count,
      per10k: totalWords ? Math.round((count / totalWords) * 10000 * 100) / 100 : 0,
      worst: ticWorst[word] || null,
    }))
    .sort((a, b) => b.count - a.count);

  // 长句：全书合计 + 每章最严重
  const longByChapter = [];
  let longTotal = 0;
  let longestOverall = 0;
  for (const c of chs) {
    const ls = longSentences(c.content, 75);
    if (ls.count > 0) {
      longByChapter.push({ order: c.order, title: c.title, count: ls.count, ratio: ls.ratio, longest: ls.longest });
    }
    longTotal += ls.count;
    if (ls.longest > longestOverall) longestOverall = ls.longest;
  }
  longByChapter.sort((a, b) => b.count - a.count);

  // 相对/累计时间短语
  const relativeTimes = [];
  for (const c of chs) {
    const arr = findRelativeTimePhrases(c.content);
    if (arr.length) relativeTimes.push({ order: c.order, title: c.title, phrases: arr });
  }

  // 元数据完整性（大纲/摘要/快照缺失、状态分布）
  const meta = {
    totalChapters: chs.length,
    draftCount: chs.filter((c) => c.status === '草稿').length,
    finalCount: chs.filter((c) => c.status === '定稿').length,
    missingOutline: chs.filter((c) => String(c.content || '').trim() && !String(c.outline || '').trim()).map((c) => c.order),
    missingSummary: chs.filter((c) => String(c.content || '').trim() && !String(c.summary || '').trim()).map((c) => c.order),
    missingSnapshot: chs.filter((c) => String(c.content || '').trim() && !c.stateSnapshot).map((c) => c.order),
  };

  return {
    summary: {
      project: project ? project.title || '' : '',
      chapters: chs.length,
      totalWords,
      avgWords: chs.length ? Math.round(totalWords / chs.length) : 0,
      crossRepeatCount: crossRepeats.length,
      longSentenceCount: longTotal,
      longSentenceLongest: longestOverall,
      relativeTimeChapters: relativeTimes.length,
      meta,
    },
    crossRepeats,
    tics,
    longByChapter: longByChapter.slice(0, 12),
    relativeTimes,
    meta,
  };
}

// 便捷：从前文数据里取本章之前最近 N 章（供 lint / PATCH 即时提醒）
export function collectPrevTexts(chapters, chapterId, limit = 3) {
  const list = Array.isArray(chapters) ? chapters : [];
  const idx = list.findIndex((c) => String(c.id || c._id || '') === String(chapterId));
  if (idx <= 0) return [];
  return list
    .slice(Math.max(0, idx - limit), idx)
    .filter((c) => String(c.content || '').trim())
    .map((c) => ({ order: c.order, title: c.title || '', content: c.content || '' }));
}
