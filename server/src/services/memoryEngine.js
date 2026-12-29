// 三层分层长记忆 + 中文 BM25 跨章原文精准召回 + 时序实体状态账本（零外部依赖，纯 JS 毫秒级运行）
// 吸收自：storyloom-ai（分层记忆+跨章互审）、ai-novelist（低上下文+10章里程碑压缩）、
//         writer-skill（三层记忆）、Graphiti/webnovel-writer（时序实体与认知状态账本）
import { countWords } from '../utils.js';

const STOP_2 = new Set([
  '一个', '什么', '这个', '那个', '自己', '我们', '他们', '不是', '没有', '可以', '因为', '所以',
  '知道', '觉得', '已经', '现在', '时候', '出来', '起来', '下去', '回去', '过去', '过来', '看着',
  '说道', '问道', '一声', '一下', '一点', '一些', '怎么', '这么', '那么', '还是', '就是', '只是',
  '但是', '不过', '如果', '虽然', '然后', '接着', '忽然', '突然', '慢慢', '缓缓', '轻轻', '微微',
  '于是', '这里', '那里', '哪里', '东西', '事情', '地方', '人们', '大家', '众人', '手里', '心里',
]);

/* ------------------------------ 中文 2-gram + 实体词分词 ------------------------------ */
function tokenizeZh(text, entityTerms = []) {
  const src = String(text || '');
  const clean = src.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, ' ');
  const tokens = [];
  // 1) 实体词精准加权命中（人名、关键物件、地名）
  for (const term of entityTerms) {
    if (!term || term.length < 2) continue;
    let pos = src.indexOf(term);
    let hits = 0;
    while (pos !== -1 && hits < 6) {
      tokens.push('E:' + term);
      hits++;
      pos = src.indexOf(term, pos + term.length);
    }
  }
  // 2) 中文连续片段切 2-gram + 数字/英文词
  const runs = clean.split(/\s+/).filter(Boolean);
  for (const r of runs) {
    if (/^[A-Za-z0-9]+$/.test(r)) {
      if (r.length >= 2) tokens.push(r.toLowerCase());
      continue;
    }
    for (let i = 0; i < r.length - 1; i++) {
      const g = r.slice(i, i + 2);
      if (!STOP_2.has(g)) tokens.push(g);
    }
  }
  return tokens;
}

/* ------------------------------ 切分章节为语义窗口（140-280 字） ------------------------------ */
function chunkChapter(ch, chIdx) {
  const paras = String(ch.content || '')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p && !/^[-—=*#]{3,}$/.test(p));
  if (!paras.length) return [];

  const chunks = [];
  let buf = [];
  let len = 0;
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    buf.push(p);
    len += p.length;
    if (len >= 160 || i === paras.length - 1) {
      const text = buf.join('\n');
      if (text.length >= 35) {
        chunks.push({
          chapterId: ch.id,
          chapterIdx: chIdx,
          chapterTitle: ch.title || `第${chIdx + 1}章`,
          text: text.length > 320 ? text.slice(0, 320) + '…' : text,
        });
      }
      // 保留最后一段做轻微滑窗重叠，避免对白被截断在窗口边界
      buf = p.length <= 120 ? [p] : [];
      len = buf.length ? p.length : 0;
    }
  }
  return chunks;
}

/* ================================================================
 * 1) 跨章 BM25 原文精准召回（在 1 ~ N-2 章正文里检索与当前章最相关的原段落）
 * ================================================================ */
export function recallCrossChapterPassages({
  chapters = [],
  characters = [],
  currentIdx = -1,
  queryText = '',
  excludeImmediatePrev = true,
  topK = 4,
} = {}) {
  const qRaw = String(queryText || '').trim();
  if (!qRaw || currentIdx <= 0) return [];

  const upperBound = excludeImmediatePrev ? Math.max(0, currentIdx - 1) : currentIdx;
  const searchChapters = chapters.slice(0, upperBound).filter((c) => c && countWords(c.content || '') >= 120);
  if (!searchChapters.length) return [];

  // 收集人物名/别称作为高权重实体词（仅限出现在查询里的，避免无差别泛召）
  const allEntityNames = [];
  for (const c of characters || []) {
    if (c.name && String(c.name).trim().length >= 2) allEntityNames.push(String(c.name).trim());
    if (c.alias && String(c.alias).trim().length >= 2) allEntityNames.push(String(c.alias).trim());
  }
  const activeEntities = [...new Set(allEntityNames)].filter((n) => qRaw.includes(n));

  // 同时抽取查询里反复出现的专名/物件词（带书名号/引号/数字金额）
  const extraKeyTerms = [
    ...(qRaw.match(/《([^》]{2,12})》/g) || []).map((s) => s.slice(1, -1)),
    ...(qRaw.match(/[“「]([^”」]{2,10})[”」]/g) || []).map((s) => s.slice(1, -1)),
  ];
  const entityTerms = [...new Set([...activeEntities, ...extraKeyTerms])].slice(0, 24);

  const docs = [];
  for (let i = 0; i < upperBound; i++) {
    const ch = chapters[i];
    if (!ch || countWords(ch.content || '') < 120) continue;
    const cs = chunkChapter(ch, i);
    for (const chunk of cs) {
      const toks = tokenizeZh(chunk.text, entityTerms);
      if (!toks.length) continue;
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      docs.push({ ...chunk, len: toks.length, tf });
    }
  }
  if (!docs.length) return [];

  const N = docs.length;
  const avgdl = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const df = new Map();
  for (const d of docs) {
    for (const term of d.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
  }

  const qTokens = tokenizeZh(qRaw, entityTerms);
  if (!qTokens.length) return [];
  const qFreq = new Map();
  for (const t of qTokens) qFreq.set(t, (qFreq.get(t) || 0) + 1);

  const k1 = 1.4;
  const b = 0.72;
  const scored = [];
  for (const d of docs) {
    let score = 0;
    const matchedEntities = [];
    for (const [term, qf] of qFreq.entries()) {
      const f = d.tf.get(term);
      if (!f) continue;
      const nDoc = df.get(term) || 1;
      const idf = Math.log(1 + (N - nDoc + 0.5) / (nDoc + 0.5));
      const isEnt = term.startsWith('E:');
      const boost = isEnt ? 2.4 : 1.0;
      const tfNorm = (f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avgdl));
      score += idf * tfNorm * boost * Math.min(2, Math.sqrt(qf));
      if (isEnt) matchedEntities.push(term.slice(2));
    }
    if (score > 1.8) {
      scored.push({
        chapterId: d.chapterId,
        chapterIdx: d.chapterIdx,
        chapterTitle: d.chapterTitle,
        text: d.text,
        score: Math.round(score * 10) / 10,
        matchedEntities: [...new Set(matchedEntities)],
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  // 多样性去重：同一章最多召回 1 条最相关原段，且优先覆盖不同历史节点
  const picked = [];
  const perCh = new Map();
  for (const item of scored) {
    const cnt = perCh.get(item.chapterId) || 0;
    if (cnt >= 1) continue;
    perCh.set(item.chapterId, cnt + 1);
    picked.push(item);
    if (picked.length >= topK) break;
  }
  return picked;
}

/* ================================================================
 * 2) 时序实体状态账本（沿 1 ~ N-1 章累计继承 stateSnapshot + 角色出场轨迹）
 *    解决：某章没生成快照就断链、隔 10 章再出场的配角失忆、物品/债务去向不明
 * ================================================================ */
export function buildTemporalLedger({ chapters = [], currentIdx = -1, castNames = [] } = {}) {
  if (currentIdx <= 0) return null;
  const prior = chapters.slice(0, currentIdx);
  // 快照距当前章超过 12 章即视为过期：既容忍中途跳过几章细纲，又绝不把几十章前的陈旧状态当“当前状态”喂给模型
  const FRESH_WINDOW = 12;

  let latestTime = '';
  let latestLocation = '';
  let latestCash = '';
  let latestCashChapter = '';
  const debtsMap = new Map();
  const itemsMap = new Map();
  const commitmentsMap = new Map();
  const charStateMap = new Map(); // name -> { lastChapter, lastIdx, status, location, injuries, knows[], wants }
  let lastSnapIdx = -1;

  // A) 从历史 stateSnapshot 沿时间轴累计状态
  for (let i = 0; i < prior.length; i++) {
    const ch = prior[i];
    const snap = ch && ch.stateSnapshot && typeof ch.stateSnapshot === 'object' ? ch.stateSnapshot : null;
    if (!snap) continue;
    lastSnapIdx = i;
    const chLabel = ch.title || `第${i + 1}章`;
    if (snap.time) latestTime = `${snap.time}（${chLabel}）`;
    if (snap.location) latestLocation = `${snap.location}（${chLabel}）`;
    if (snap.cashOnHand && snap.cashOnHand !== '未知') {
      latestCash = snap.cashOnHand;
      latestCashChapter = chLabel;
    }
    // 期限/物件/约定：每份快照都是完整状态表（已清掉的不会再列），必须以最新快照整表覆盖，
    // 否则旧数据只增不减，早已还清的债务、已丢的物件会永远挂在账本上误导模型。
    debtsMap.clear();
    for (const d of Array.isArray(snap.debts) ? snap.debts : []) {
      const s = String(d || '').trim();
      if (s) debtsMap.set(s.slice(0, 14), `${s} [${chLabel}]`);
    }
    itemsMap.clear();
    for (const it of Array.isArray(snap.keyItems) ? snap.keyItems : []) {
      const s = String(it || '').trim();
      if (!s) continue;
      const key = s.split(/[-—:：]/)[0].trim().slice(0, 12) || s.slice(0, 12);
      itemsMap.set(key, `${s} [${chLabel}]`);
    }
    commitmentsMap.clear();
    for (const cm of Array.isArray(snap.openCommitments) ? snap.openCommitments : []) {
      const s = String(cm || '').trim();
      if (s) commitmentsMap.set(s.slice(0, 16), `${s} [${chLabel}]`);
    }
    if (Array.isArray(snap.characters)) {
      for (const c of snap.characters) {
        if (!c || !c.name) continue;
        const name = String(c.name).trim();
        const prev = charStateMap.get(name) || { knows: [] };
        const knows = [...prev.knows];
        if (c.knows && !knows.some((k) => k.includes(c.knows))) {
          knows.push(`${c.knows}(${chLabel})`);
        }
        // 若新快照显式标明伤病为「无」，清除旧伤病（修复伤病永不痊愈的僵尸状态）
        const nextInjuries = c.injuries !== undefined && String(c.injuries).trim() !== ''
          ? String(c.injuries).trim()
          : prev.injuries || '无';
        charStateMap.set(name, {
          name,
          lastChapter: chLabel,
          lastIdx: i,
          status: c.status || prev.status || '在场',
          location: c.location || prev.location || '',
          injuries: nextInjuries,
          knows: knows.slice(-3),
          wants: c.wants || prev.wants || '',
        });
      }
    }
  }

  // 快照断层保护：最近 FRESH_WINDOW 章内没有更新过快照 → 全局状态（时间/地点/银钱/债务/物件/约定）一律不当“当前”输出
  const fresh = lastSnapIdx >= 0 && currentIdx - lastSnapIdx <= FRESH_WINDOW;
  if (!fresh) {
    latestTime = '';
    latestLocation = '';
    latestCash = '';
    latestCashChapter = '';
    debtsMap.clear();
    itemsMap.clear();
    commitmentsMap.clear();
  }
  const freshChars = [...charStateMap.values()].filter((c) => fresh && currentIdx - c.lastIdx <= FRESH_WINDOW);

  // B) 扫描本章出场但隔了 >= 3 章未露面的角色：定位他们“上次出场在哪章 + 当时一句原境”
  const returningChars = [];
  for (const name of castNames || []) {
    if (!name || name.length < 2) continue;
    let lastSeenIdx = -1;
    let lastSnippet = '';
    for (let i = prior.length - 1; i >= 0; i--) {
      const body = String(prior[i].content || '');
      const pos = body.indexOf(name);
      if (pos >= 0) {
        lastSeenIdx = i;
        const from = Math.max(0, pos - 40);
        lastSnippet = body.slice(from, pos + 100).replace(/\s+/g, ' ').trim();
        break;
      }
    }
    const gap = lastSeenIdx >= 0 ? currentIdx - lastSeenIdx : -1;
    const snapInfo = charStateMap.get(name) || null;
    const snapFresh = !!snapInfo && currentIdx - snapInfo.lastIdx <= FRESH_WINDOW && currentIdx - snapInfo.lastIdx >= 2;
    if (gap >= 3 || snapFresh) {
      returningChars.push({
        name,
        lastSeenChapter: lastSeenIdx >= 0 ? prior[lastSeenIdx].title : snapInfo ? snapInfo.lastChapter : '',
        gapChapters: gap,
        snippet: lastSnippet,
        ledger: snapInfo,
      });
    }
  }

  const hasAny =
    latestCash ||
    debtsMap.size ||
    itemsMap.size ||
    commitmentsMap.size ||
    freshChars.length ||
    returningChars.length;
  if (!hasAny) return null;

  return {
    fresh,
    lastSnapChapter: lastSnapIdx >= 0 ? (prior[lastSnapIdx].title || `第${lastSnapIdx + 1}章`) : '',
    latestTime,
    latestLocation,
    latestCash: latestCash ? `${latestCash}（最近更新：${latestCashChapter}）` : '',
    debts: [...debtsMap.values()].slice(-6),
    keyItems: [...itemsMap.values()].slice(-8),
    openCommitments: [...commitmentsMap.values()].slice(-6),
    characters: freshChars.filter((c) => !castNames.length || castNames.includes(c.name)).slice(0, 10),
    returningChars: returningChars.slice(0, 6),
  };
}

/* ================================================================
 * 3) 三层分层长记忆拼装（直接注入章节写作包）
 *    Tier 1: 近 2-3 章剧情强衔接（N-2, N-3 摘要与局面变化；N-1 原文另行完整附带）
 *    Tier 2: 近 4-12 章滚动剧情脉络 + 阶段压缩里程碑（tags 含「阶段压缩」）
 *    Tier 3: 跨章 BM25 原文精准召回 + 时序实体状态账本 + 久别重逢角色回忆卡
 * ================================================================ */
export function buildLayeredMemoryBlock({
  chapters = [],
  characters = [],
  memory = [],
  currentIdx = -1,
  queryText = '',
  castNames = [],
  hasPrevSnapshot = false,
} = {}) {
  if (currentIdx <= 0) return { text: '', meta: { recentCount: 0, rollingCount: 0, milestonesCount: 0, recalled: [], returningCount: 0, hasLedger: false } };

  const out = [];

  // Tier 1: 近景第 N-2、N-3 章（N-1 原文已在写作包主节完整给出）
  const recentChs = [];
  for (let i = Math.max(0, currentIdx - 3); i < Math.max(0, currentIdx - 1); i++) {
    const c = chapters[i];
    if (!c) continue;
    const sum = String(c.summary || (c.stateSnapshot && c.stateSnapshot.summaryDelta) || c.outline || '').replace(/\s+/g, ' ').trim();
    if (sum) recentChs.push(`- ${c.title}：${sum.slice(0, 150)}`);
  }

  // Tier 2: 中程第 N-12 ~ N-4 章滚动脉络 + 阶段压缩里程碑
  const rollingChs = [];
  const rollStart = Math.max(0, currentIdx - 11);
  const rollEnd = Math.max(0, currentIdx - 3);
  for (let i = rollStart; i < rollEnd; i++) {
    const c = chapters[i];
    if (!c) continue;
    const sum = String(c.summary || (c.stateSnapshot && c.stateSnapshot.summaryDelta) || c.outline || '').replace(/\s+/g, ' ').trim();
    if (sum) rollingChs.push(`- ${c.title}：${sum.slice(0, 55)}`);
  }

  const milestones = (memory || []).filter(
    (m) => m && /阶段压缩|里程碑/.test(String(m.tags || '') + ' ' + String(m.title || ''))
  );

  // Tier 3A: 时序实体账本
  const ledger = buildTemporalLedger({ chapters, currentIdx, castNames });

  // Tier 3B: 跨章 BM25 原文精准召回（在 1 ~ N-2 章正文检索）
  const recalled = recallCrossChapterPassages({
    chapters,
    characters,
    currentIdx,
    queryText,
    excludeImmediatePrev: true,
    topK: 2,
  });

  if (recentChs.length || rollingChs.length || milestones.length) {
    out.push('', '## 分层长记忆（近景衔接 + 中程脉络 + 阶段里程碑，防写到后文失忆）');
    if (milestones.length) {
      out.push('### 远期阶段里程碑（10章压缩沉淀）');
      for (const m of milestones.slice(-2)) {
        out.push(`- **${m.title}**：${String(m.content || '').replace(/\s+/g, ' ').slice(0, 180)}`);
      }
    }
    if (rollingChs.length) {
      out.push('### 中程剧情脉络（前 4—12 章）');
      out.push(...rollingChs);
    }
    if (recentChs.length) {
      out.push('### 近景衔接（前 2—3 章）');
      out.push(...recentChs);
    }
  }

  if (ledger) {
    // 按前 8 字去重并保持最新更新项在尾部
    const tidyList = (arr, take, clipLen) => {
      const m = new Map();
      for (const x of arr || []) {
        const t = String(x || '').trim();
        if (t) {
          const k = t.slice(0, 8);
          m.delete(k);
          m.set(k, t);
        }
      }
      return [...m.values()].slice(-take).map((x) => (x.length > clipLen ? x.slice(0, clipLen - 1) + '…' : x));
    };
    out.push('', '## 时序实体与认知账本（跨章累计：未结事项、关键物件与人物认知边界）');
    if (!hasPrevSnapshot && ledger.latestCash) out.push(`- 主角最新银钱记录：${String(ledger.latestCash).slice(0, 96)}`);
    if (!hasPrevSnapshot && ledger.debts.length) out.push(`- 债务与期限：${tidyList(ledger.debts, 3, 46).join('；')}`);
    if (ledger.keyItems.length) out.push(`- 关键物件：${tidyList(ledger.keyItems, 4, 36).join('；')}`);
    if (ledger.openCommitments.length) out.push(`- 未兑现约定/死线：${tidyList(ledger.openCommitments, 3, 48).join('；')}`);
    if (ledger.characters.length) {
      out.push('- 核心人物跨章认知与状态：');
      for (const c of ledger.characters.slice(0, 4)) {
        const bits = [
          c.status ? `状态:${c.status}` : '',
          c.injuries && c.injuries !== '无' ? `伤病:${c.injuries}` : '',
          c.knows && c.knows.length ? `已知:${c.knows.slice(-1).map((k) => String(k).slice(0, 42)).join('；')}` : '',
          c.wants ? `诉求:${String(c.wants).slice(0, 20)}` : '',
        ].filter(Boolean);
        if (bits.length) out.push(`  · ${c.name}（最近记录 ${c.lastChapter}）｜${bits.join(' / ')}`);
      }
    }
    if (ledger.returningChars.length) {
      out.push('- 隔章再出场人物“上次露面回忆卡”：');
      for (const rc of ledger.returningChars.slice(0, 2)) {
        out.push(`  · **${rc.name}**（距上次出场已隔 ${rc.gapChapters} 章，上次在 ${rc.lastSeenChapter}）：「${rc.snippet.slice(0, 44)}…」`);
      }
    }
  }

  if (recalled.length) {
    out.push('', '## 跨章原文精准召回（BM25 自动从早期正文中检索到的高度相关原段，严禁与这些前文事实冲突）');
    for (const r of recalled) {
      const entTag = r.matchedEntities.length ? ` · 命中：${r.matchedEntities.slice(0, 3).join('、')}` : '';
      out.push(`- **[${r.chapterTitle}${entTag}]** ${r.text.replace(/\n+/g, ' / ').slice(0, 220)}`);
    }
  }

  return {
    text: out.join('\n'),
    meta: {
      recentCount: recentChs.length,
      rollingCount: rollingChs.length,
      milestonesCount: milestones.length,
      recalled: recalled.map((r) => ({
        chapterId: r.chapterId,
        chapterTitle: r.chapterTitle,
        score: r.score,
        matchedEntities: r.matchedEntities,
        preview: r.text.slice(0, 75),
      })),
      returningCount: ledger ? ledger.returningChars.length : 0,
      hasLedger: !!ledger,
    },
  };
}
