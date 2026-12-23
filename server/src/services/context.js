// 上下文包 / 导出文本的拼装逻辑（服务端）
import { countWords, dateStr } from '../utils.js';

export const DEFAULT_MODS = {
  meta: true,
  memCore: true,
  memSummaries: true,
  chapters: true,
  chars: true,
  settings: true,
  foreshadow: true,
  timeline: true,
  library: true,
  chapterSummary: true,
  chapterBody: false,
};
export const MOD_KEYS = Object.keys(DEFAULT_MODS);

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四'];

export function summarizeSources(data, mods = DEFAULT_MODS) {
  const chapters = data.chapters || [];
  const characters = data.characters || [];
  const settings = data.settings || [];
  const foreshadow = data.foreshadow || [];
  const timeline = data.timeline || [];
  const library = data.library || [];
  const memory = data.memory || [];
  return {
    chapters: mods.chapters ? chapters.length : 0,
    characters: mods.chars ? characters.length : 0,
    settings: mods.settings ? settings.length : 0,
    timeline: mods.timeline ? timeline.length : 0,
    foreshadow: mods.foreshadow ? foreshadow.length : 0,
    library: mods.library ? library.length : 0,
    memory: (mods.memCore || mods.memSummaries) ? memory.length : 0,
  };
}

export function parseMods(modsParam) {
  if (modsParam == null) return { ...DEFAULT_MODS };
  const mods = {};
  for (const k of MOD_KEYS) mods[k] = false;
  String(modsParam)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((k) => {
      if (k in mods) mods[k] = true;
    });
  return mods;
}

function chTitle(chapters, id) {
  const c = chapters.find((x) => x.id === id);
  return c ? c.title : '';
}

/* ------------------------------ 上下文包 ------------------------------ */
export function buildContextText(project, data, { chapterId = '', mods = DEFAULT_MODS } = {}) {
  const chapters = data.chapters || [];
  const characters = data.characters || [];
  const settings = data.settings || [];
  const foreshadow = data.foreshadow || [];
  const timeline = data.timeline || [];
  const library = data.library || [];
  const memory = data.memory || [];

  const chIdx = chapters.findIndex((x) => x.id === chapterId);
  const ch = chIdx >= 0 ? chapters[chIdx] : null;
  const prevCh = chIdx > 0 ? chapters[chIdx - 1] : null;
  const nextCh = chIdx >= 0 && chIdx < chapters.length - 1 ? chapters[chIdx + 1] : null;
  const out = [];
  let n = 0;
  const section = (title) => {
    n += 1;
    out.push('', `## ${CN_NUM[n - 1] || n}、${title}`);
  };

  out.push(`# 全库写作上下文包 · 《${project.title}》${project.volume ? ' ' + project.volume : ''}`);
  out.push(
    '> 铁律：以下全部资料来自作品数据库（大纲、章节细纲、人物库、世界观、史实与故事时间线、伏笔台、资料库、记忆库）。' +
      '写作与讨论必须严格以这些资料为唯一事实依据，禁止凭空编造重要新人物、历史年份、官职、制度或与已有设定冲突的情节；未到回收章节的伏笔不要提前揭晓。'
  );

  if (mods.meta) {
    section('作品信息');
    out.push(`- 书名：《${project.title}》`);
    if (project.volume) out.push(`- 卷名：${project.volume}`);
    if (project.era) out.push(`- 时代：${project.era}`);
    if (project.logline) out.push(`- 梗概：${project.logline}`);
    if (ch) out.push(`- 当前章节：${ch.title}（${ch.status || '草稿'}，第 ${chIdx + 1} / ${chapters.length} 章）`);
  }

  if (mods.memCore) {
    const coreTypes = ['世界状态', '角色状态', '写作约定', '剧情决策'];
    const core = memory.filter((x) => coreTypes.includes(x.type));
    if (core.length) {
      section('长期记忆（核心设定与写作约定）');
      for (const k of coreTypes) {
        const items = core.filter((x) => x.type === k);
        if (!items.length) continue;
        out.push('', `### ${k}`);
        items.forEach((x) => out.push(`- ${x.title}：${x.content}${x.tags ? '（标签：' + x.tags + '）' : ''}`));
      }
    }
  }

  if (mods.memSummaries) {
    const sm = memory.filter((x) => x.type === '章节摘要');
    const chSums = chapters.filter((c) => String(c.summary || '').trim());
    if (chSums.length || sm.length) {
      section('章节摘要记忆（写后剧情进展）');
      chSums.forEach((c) => out.push(`- ${c.title}：${String(c.summary).replace(/\s+/g, ' ').trim()}`));
      sm.forEach((x) => out.push(`- ${x.date ? '[' + x.date + '] ' : ''}${x.title}：${x.content}`));
    }
  }

  if (mods.chapters && chapters.length) {
    section('全书章节目录与剧情衔接');
    chapters.forEach((c, idx) => {
      const mark = ch && c.id === ch.id ? '【当前章】' : '';
      const wc = countWords(c.content);
      const sum = String(c.summary || c.outline || '').replace(/\s+/g, ' ').trim();
      out.push(`- ${mark}${idx + 1}. ${c.title}（${c.status || '草稿'}${wc ? ' · ' + wc + '字' : ''}）${sum ? '：' + sum : ''}`);
    });
    if (prevCh) {
      const prevBody = String(prevCh.content || '').trim();
      if (prevBody) {
        const tail = prevBody.length > 700 ? '……' + prevBody.slice(-700) : prevBody;
        out.push('', `### 上一章衔接（${prevCh.title} 结尾）`, tail);
      }
    }
    if (nextCh) {
      out.push(
        '',
        `### 下一章细纲（${nextCh.title}，供控制本章收束边界，切勿提前写掉下一章核心剧情）`,
        nextCh.outline || nextCh.summary || '（暂无细纲）'
      );
    }
  }

  if (mods.chars && characters.length) {
    const present = characters.filter((x) => !x.status || x.status === '在场');
    const off = characters.filter((x) => x.status && x.status !== '在场');
    section(`全人物库（共 ${characters.length} 人：在场 ${present.length} 人，离场/死亡 ${off.length} 人）`);
    if (present.length) {
      out.push('', '### 在场人物（可直接出场）');
      present.forEach((x) => {
        const head = `${x.name}${x.alias ? '（' + x.alias + '）' : ''} ［${x.role || '身份待定'}${x.age ? ' · ' + x.age + ' 岁' : ''}］`;
        out.push('', `#### ${head}`);
        if (x.camp) out.push(`- 阵营：${x.camp}`);
        if (x.appearance) out.push(`- 外貌：${x.appearance}`);
        if (x.personality) out.push(`- 性格：${x.personality}`);
        if (x.relations) out.push(`- 关系：${String(x.relations).replace(/\n/g, '；')}`);
        if (x.firstChapter) out.push(`- 首次出场：${x.firstChapter}`);
        if (x.tags) out.push(`- 标签：${x.tags}`);
        if (x.notes) out.push(`- 备注：${x.notes}`);
      });
    }
    if (off.length) {
      out.push('', '### 不在场 / 离场 / 死亡人物（未经安排勿直接出场，但对话提及或回忆时严格以此为准、不可乱造）');
      off.forEach((x) => {
        const parts = [
          `**${x.name}**${x.alias ? '（' + x.alias + '）' : ''}`,
          `状态：${x.status}`,
          x.role ? `身份：${x.role}` : '',
          x.age ? `年龄：${x.age}` : '',
          x.camp ? `阵营：${x.camp}` : '',
          x.personality ? `性格：${String(x.personality).replace(/\n/g, ' ')}` : '',
          x.relations ? `关系：${String(x.relations).replace(/\n/g, '；')}` : '',
          x.notes ? `备注：${String(x.notes).replace(/\n/g, ' ')}` : '',
        ].filter(Boolean);
        out.push(`- ${parts.join('｜')}`);
      });
    }
  }

  if (mods.settings) {
    const groups = {};
    settings.forEach((x) => {
      const k = x.category || '其他';
      (groups[k] = groups[k] || []).push(x);
    });
    const keys = Object.keys(groups);
    if (keys.length) {
      section('世界观设定');
      keys.forEach((k) => {
        out.push('', `### ${k}`);
        groups[k].forEach((x) => {
          const extra = [x.tags ? '标签：' + x.tags : '', x.source ? '出处：' + x.source : ''].filter(Boolean).join(' · ');
          out.push(`- **${x.title}**：${String(x.content || '').replace(/\n/g, ' ')}${extra ? '（' + extra + '）' : ''}`);
        });
      });
    }
  }

  if (mods.foreshadow && foreshadow.length) {
    const openFs = foreshadow.filter((x) => x.status === '未回收');
    const doneFs = foreshadow.filter((x) => x.status === '已回收');
    if (openFs.length || doneFs.length) {
      section('伏笔台（严守埋设与回收节点）');
      if (openFs.length) {
        out.push('', '### 未回收伏笔（未到回收章节勿提前揭晓）');
        openFs.forEach((x) => {
          const payoff = chTitle(chapters, x.payoffChapter) || String(x.payoffLabel || '').trim();
          const planted = chTitle(chapters, x.plantedChapter) || String(x.plantedLabel || '').trim() || '未关联';
          out.push(
            `- 《${x.title}》（埋设于：${planted}${payoff ? ' → 计划回收：' + payoff : ''}）：${x.content}${x.notes ? ' 备注：' + x.notes : ''}`
          );
        });
      }
      if (doneFs.length) {
        out.push('', '### 已回收伏笔（已经揭晓，勿再重复触发或写冲突）');
        doneFs.forEach((x) => {
          out.push(
            `- 《${x.title}》（埋设：${chTitle(chapters, x.plantedChapter) || String(x.plantedLabel || '').trim() || '未关联'} → 回收：${chTitle(chapters, x.payoffChapter) || String(x.payoffLabel || '').trim() || '未关联'}）：${x.content}`
          );
        });
      }
    }
  }

  if (mods.timeline && timeline.length) {
    const story = timeline.filter((x) => (x.source === '正文' || x.source === '摘要') && x.chapterId);
    const hist = timeline.filter((x) => !((x.source === '正文' || x.source === '摘要') && x.chapterId));
    if (hist.length || story.length) {
      section('时间线（史实背景 + 故事线）');
      if (hist.length) {
        out.push('', '### 史实背景与年表（硬边界，年份与大事不可违背）');
        hist.forEach((x) => {
          const meta = [x.date || '', x.place ? '地点 ' + x.place : '', x.source || '史实'].filter(Boolean).join(' · ');
          out.push(`- [${meta}] ${x.title}${x.characters ? '（人物：' + x.characters + '）' : ''}：${x.content}`);
        });
      }
      if (story.length) {
        const orderOf = new Map(chapters.map((c, i) => [c.id, i]));
        story.sort((a, b) => (orderOf.get(a.chapterId) ?? 999) - (orderOf.get(b.chapterId) ?? 999));
        const chTitleOf = new Map(chapters.map((c) => [c.id, c.title]));
        out.push('', '### 故事时间线（跟着正文走，按章节顺序）');
        story.forEach((x) => {
          const tag = x.source === '正文' ? '正文' : '据摘要';
          const meta = [chTitleOf.get(x.chapterId) || '', x.date || '', x.place ? '地点 ' + x.place : ''].filter(Boolean).join(' · ');
          out.push(`- [${meta}] ${x.title}${x.characters ? '（人物：' + x.characters + '）' : ''}：${x.content}（${tag}）`);
        });
      }
    }
  }

  if (mods.library && library.length) {
    section('大纲与资料库（权威参考，含总纲、历史人物使用表与考据）');
    // 优先保证大纲与设定完整输出，单条极长资料做温和上限保护（默认 65,000 字，足以完整容纳当前全部总纲与资料）
    const MAX_ITEM_CHARS = 65000;
    library.forEach((x) => {
      out.push('', `### ${x.title}${x.category ? ' · ' + x.category : ''}`);
      if (x.source || x.tags) {
        const meta = [x.source ? '来源：' + x.source : '', x.tags ? '标签：' + x.tags : ''].filter(Boolean).join(' · ');
        out.push(`- ${meta}`);
      }
      if (x.excerpt) {
        const raw = String(x.excerpt);
        const body = raw.length > MAX_ITEM_CHARS ? raw.slice(0, MAX_ITEM_CHARS) + '\n（注：超出单条上下文上限已截断）' : raw;
        out.push(`> ${body.replace(/\n/g, '\n> ')}`);
      }
      if (x.note) out.push(`- 作者备注：${x.note}`);
    });
  }

  if (ch) {
    if (mods.chapterSummary && (ch.outline || ch.summary)) {
      section(`当前章节（${ch.title}）细纲与摘要`);
      if (ch.outline) out.push(`### 本章细纲（写前蓝图）\n${ch.outline}`);
      if (ch.summary) out.push(`### 本章摘要（写后梗概）\n${ch.summary}`);
    }
    if (mods.chapterBody) {
      section(`当前章节正文（${ch.title}）`);
      out.push(ch.content || '（本章尚未着笔。请基于以上全库资料续写或起稿本章。）');
    }
  }

  out.push('', '---', '请严格依据以上数据库资料进行创作或讨论：');
  return out.join('\n');
}

/* ------------------------------ 全书 Markdown ------------------------------ */
export function buildBookMarkdown(project, data) {
  const chapters = data.chapters || [];
  let md = `# 《${project.title}》\n\n`;
  if (project.volume) md += `> ${project.volume}${project.era ? ' · ' + project.era : ''}\n\n`;
  if (project.logline) md += project.logline + '\n\n';
  chapters.forEach((c) => {
    md += `\n\n---\n\n## ${c.title}\n\n${c.content || '（本章尚未着笔）'}\n`;
  });
  return md;
}

/* ------------------------------ 记忆同步 Markdown ------------------------------ */
export function buildMemoryMarkdown(project, data) {
  const chapters = data.chapters || [];
  const characters = data.characters || [];
  const settings = data.settings || [];
  const foreshadow = data.foreshadow || [];
  const timeline = data.timeline || [];
  const library = data.library || [];
  const memory = data.memory || [];

  const totalWords = chapters.reduce((s, c) => s + countWords(c.content), 0);
  const out = [];
  out.push(`# 《${project.title}》长期记忆（由墨海写作工作台同步）`);
  out.push('');
  out.push(`> 更新时间：${dateStr()} · 来源：novel-workbench-system 导出`);
  out.push('');
  out.push('## 作品');
  out.push(`- 书名：《${project.title}》`);
  if (project.volume) out.push(`- 卷名：${project.volume}`);
  if (project.era) out.push(`- 时代：${project.era}`);
  if (project.logline) out.push(`- 梗概：${project.logline}`);
  out.push(`- 进度：${chapters.length} 章，共 ${totalWords} 字（目标 ${project.targetWords} 字）`);
  out.push('');
  out.push('## 写作约定与记忆');
  memory
    .slice()
    .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
    .forEach((x) => out.push(`- **[${x.type || '记忆'}] ${x.title}**：${x.content}`));
  out.push('');
  out.push('## 人物');
  characters.forEach((c) => {
    out.push(
      `- **${c.name}**${c.alias ? '（' + c.alias + '）' : ''}｜${c.status || '在场'}｜${c.role || ''}${c.camp ? ' · ' + c.camp : ''}${c.personality ? '｜性格：' + c.personality : ''}`
    );
  });
  out.push('');
  out.push('## 世界观设定');
  settings.forEach((s) => out.push(`- **[${s.category || '其他'}] ${s.title}**：${String(s.content || '').replace(/\n/g, ' ')}`));
  out.push('');
  out.push('## 未回收伏笔');
  foreshadow
    .filter((x) => x.status === '未回收')
    .forEach((f) => out.push(`- 《${f.title}》（埋设：${chTitle(chapters, f.plantedChapter) || String(f.plantedLabel || '').trim() || '未关联'}${String(f.payoffLabel || '').trim() ? ' → 计划回收：' + String(f.payoffLabel).trim() : ''}）：${f.content}`));
  out.push('');
  out.push('## 章节进度');
  chapters.forEach((c) => out.push(`- ${c.title}（${c.status}，${countWords(c.content)} 字）${c.summary ? '：' + c.summary : c.outline ? '：' + c.outline : ''}`));
  out.push('');
  out.push('## 资料库');
  library.forEach((l) => out.push(`- [${l.category || '资料'}] ${l.title}：${String(l.excerpt || '').replace(/\n/g, ' ')}${l.source ? '（来源：' + l.source + '）' : ''}`));
  out.push('');
  return out.join('\n');
}

/* ================================================================
 * 章节写作包（紧凑版）—— 给 /ai/plan 与 /ai/write(fromSummary/continue/polish) 用
 * 只带「写这一章真正用得上」的资料：本章细纲、下一章边界、上一章结尾原文、
 * 本章出场人物卡、相关设定 / 伏笔 / 时间线、当前状态记忆、硬数字规则。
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

export function buildWriteContext(project, data, { chapterId = '', extraText = '' } = {}) {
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

  const prevBody = prevCh ? String(prevCh.content || '').trim() : '';
  const prevTail = prevBody ? (prevBody.length > 1600 ? '……' + prevBody.slice(-1600) : prevBody) : '';
  const hay = [ch && ch.outline, ch && ch.summary, extraText, prevTail, nextCh && nextCh.outline].filter(Boolean).join('\n');

  const out = [];
  out.push(`# 章节写作包 · 《${project.title}》${project.volume ? ' ' + project.volume : ''}${project.era ? '（' + project.era + '）' : ''}`);
  if (project.logline) out.push(`- 全书梗概：${project.logline}`);
  out.push('> 本包只含写这一章真正需要的资料；一切人物、数字、期限、地点、谁知道什么都以本包与细纲为准，不得自行改动或新造。');

  /* 一、本章任务 */
  out.push('', '## 一、本章细纲（本章必须演完的内容）');
  if (ch) {
    out.push(`- 章节：${ch.title}（第 ${idx + 1} / ${chapters.length} 章 · ${ch.status || '草稿'} · 当前 ${countWords(ch.content)} 字）`);
    out.push(String(ch.outline || ch.summary || '（无细纲，请严格按上一章结尾与下一章边界推进）').trim());
  } else {
    out.push('（未指定章节）');
  }
  if (nextCh) {
    out.push('', `## 二、下一章边界（只用来防止抢写；本章绝不能写掉它的核心事件）`);
    out.push(`下一章：${nextCh.title}\n${String(nextCh.outline || nextCh.summary || '（无）').trim()}`);
  }

  /* 上一章结构化状态快照（JSON Fact Sheet，比散文更稳的硬事实锚点） */
  const prevSnap = prevCh && prevCh.stateSnapshot && typeof prevCh.stateSnapshot === 'object' ? prevCh.stateSnapshot : null;
  if (prevSnap) {
    out.push('', '## 上一章结束时的结构化事实快照（硬约束：不得违背）');
    out.push(formatStateSnapshot(prevSnap));
  }

  /* 上一章结尾原文 = 最硬的衔接依据 */
  out.push('', `## ${nextCh ? '三' : '二'}、上一章结尾原文（必须无缝承接；上一章没发生的事不能当已发生）`);
  if (prevCh) {
    out.push(`上一章：${prevCh.title}（${countWords(prevCh.content)} 字）`);
    out.push('<<<上一章结尾开始>>>');
    out.push(prevTail || `（上一章无正文，仅有细纲：${String(prevCh.outline || prevCh.summary || '无').trim()}）`);
    out.push('<<<上一章结尾结束>>>');
  } else {
    out.push('（这是全书第一章，无上一章）');
  }

  /* 出场人物卡（按本章【本章人物】标签 + 摘要/正文/上章衔接 + firstChapter 登场章次智能调度） */
  const curTitle = ch ? String(ch.title || '') : '';
  const curSum = ch ? String(ch.outline || ch.summary || '') : '';
  const chNoM = curTitle.match(/^第\s*(\d+)\s*章/);
  const curChNo = chNoM ? Number(chNoM[1]) : idx >= 0 ? idx + 1 : 0;
  // 检测本章摘要里显式标注的【本章人物：A、B、C】
  const explicitTagM = curSum.match(/【本章人物[：:]([^】]+)】/);
  const explicitNames = explicitTagM
    ? explicitTagM[1]
        .split(/[、,，/；;\s]+/)
        .map((s) => s.replace(/（[^）]*）|\([^)]*\)/g, '').trim())
        .filter(Boolean)
    : [];
  const parseFirstChNo = (fc) => {
    const s = String(fc || '');
    if (/不可出场|卷[二三四五六]/.test(s) && !/^第\s*\d+\s*章/.test(s)) return { v1No: null, blocked: /不可出场/.test(s), laterVol: /卷[二三四五六]/.test(s), mentionOnly: /被提及|仅提及|襁褓/.test(s) };
    const m = s.match(/第\s*(\d+)\s*章/);
    return { v1No: m ? Number(m[1]) : null, blocked: /不可出场/.test(s), laterVol: false, mentionOnly: /被提及|仅提及|襁褓/.test(s) };
  };

  const castScored = [];
  const holdBack = [];
  for (const c of characters) {
    const names = [c.name, c.alias].map((n) => String(n || '').trim()).filter(Boolean);
    const isMain = /主角/.test(String(c.role || ''));
    const inExplicit = explicitNames.some((en) => names.some((n) => n === en || n.includes(en) || en.includes(n)));
    const inCur = names.some((n) => curTitle.includes(n) || curSum.includes(n) || String(extraText || '').includes(n));
    const inPrev = names.some((n) => prevTail.includes(n));
    const meta = parseFirstChNo(c.firstChapter);
    const isDebut = curChNo > 0 && meta.v1No === curChNo;
    const isSoon = curChNo > 0 && meta.v1No && curChNo < meta.v1No && curChNo <= 30;

    if (meta.blocked) {
      if (inCur || inExplicit) holdBack.push(`${c.name}（史实铁律：不可正面出场，仅可提及）`);
      continue;
    }
    if (curChNo > 0 && curChNo <= 30 && meta.laterVol && !inExplicit) {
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
  const cast = castScored.slice(0, 12);

  out.push('', '## 本章出场人物卡（按本章细纲与登场章次自动调度，口吻/年龄/身份/关系必须严格对齐）');
  if (explicitNames.length) {
    out.push(`- 细纲指定本章人物：${explicitNames.join('、')}`);
  }
  if (cast.length) {
    for (const { c: x, debut, mentionOnly } of cast) {
      const flag = mentionOnly ? ' · 仅可提及' : debut ? ' · 本章首次登场' : '';
      out.push(`### ${x.name}${x.alias ? '（' + x.alias + '）' : ''}［${x.role || '身份待定'}${x.age ? ' · ' + x.age + ' 岁' : ''} · ${x.status || '在场'}${flag}］`);
      if (x.camp) out.push(`- 阵营：${x.camp}`);
      if (x.appearance) out.push(`- 外貌：${String(x.appearance).replace(/\n/g, ' ')}`);
      if (x.personality) out.push(`- 性格：${String(x.personality).replace(/\n/g, ' ')}`);
      if (x.relations) out.push(`- 关系：${String(x.relations).replace(/\n/g, '；')}`);
      if (x.firstChapter) out.push(`- 登场节点：${x.firstChapter}`);
      if (x.tags) out.push(`- 标签：${x.tags}`);
      if (x.notes) out.push(`- 备注：${String(x.notes).replace(/\n/g, ' ')}`);
    }
    if (holdBack.length) {
      out.push('', '**出场禁令（严格执行）**：');
      for (const h of holdBack) out.push(`- ${h}`);
    }
    out.push('（细纲里点名的次要角色如未建档，可按细纲写，但不得给他们编造重要背景或改变身份；未到登场章次的人物绝不可提前强行出场。）');
  } else {
    out.push('（本章无已建档出场人物；按细纲写，不得新造重要人物。）');
  }

  /* 相关设定 */
  const hayGrams = bigrams(hay + ' ' + cast.map(({ c: x }) => (x.name || '') + (x.role || '')).join(' '));
  const CORE_SETTING = /借贷|货币|物价|数据核对|行话|市井|丧葬|语言基准|称谓/;
  const scored = settings.map((s) => {
    let score = 0;
    const title = String(s.title || '');
    for (const g of bigrams(title)) if (hayGrams.has(g)) score += 1;
    if (CORE_SETTING.test(title)) score += 1.5;
    if (String(hay).includes(title)) score += 3;
    return { s, score };
  }).filter((x) => x.score > 0.5).sort((a, b) => b.score - a.score).slice(0, 5);
  if (scored.length) {
    out.push('', '## 相关设定与考据（只摘与本章相关的条目，原文有节选）');
    for (const { s } of scored) {
      const content = String(s.content || '').replace(/\n+/g, ' ').trim();
      out.push(`### ${s.title}${s.category ? ' · ' + s.category : ''}`);
      out.push(content.length > 480 ? content.slice(0, 480) + '…（节选）' : content);
    }
  }

  /* 相关资料库考据（自动排除超长总纲全文，只按相关性联想考据卡，避免 7 万字稀释提示词） */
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
      // 提前给首卷通用考据温和加权
      if (curChNo > 0 && curChNo <= 18 && /松江府|功名司法/.test(title)) score += 2;
      if (curChNo >= 18 && curChNo <= 30 && /福船|海禁|月港|朱印船|长崎/.test(title + tags)) score += 1.5;
      return { l, score };
    })
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (libScored.length) {
    out.push('', '## 相关历史考据（从「资料库」自动联想，仅摘最相关 3 条，严禁违背）');
    for (const { l } of libScored) {
      const ex = String(l.excerpt || '').replace(/\n+/g, ' ').trim();
      out.push(`### [${l.category || '资料'}] ${l.title}${l.source ? '（' + l.source + '）' : ''}`);
      out.push(ex.length > 460 ? ex.slice(0, 460) + '…（节选）' : ex);
      if (l.note) out.push(`- 提示：${String(l.note).replace(/\n/g, ' ').slice(0, 140)}`);
    }
  }

  /* 相关伏笔 */
  const idxOf = new Map(chapters.map((c, i) => [c.id, i]));
  const fsHit = (foreshadow || []).filter((f) => {
    const p = idxOf.has(f.plantedChapter) ? idxOf.get(f.plantedChapter) : -99;
    const r = idxOf.has(f.payoffChapter) ? idxOf.get(f.payoffChapter) : 999;
    return (p >= idx - 1 && p <= idx + 2) || (r >= idx && r <= idx + 4) || hay.includes(String(f.title || '').slice(0, 4));
  });
  if (fsHit.length) {
    out.push('', '## 伏笔提醒（未到回收点绝不提前揭晓）');
    for (const f of fsHit.slice(0, 5)) {
      const fPlant = chTitle(chapters, f.plantedChapter) || String(f.plantedLabel || '').trim() || '未关联';
      const fPay = chTitle(chapters, f.payoffChapter) || String(f.payoffLabel || '').trim();
      out.push(`- 《${f.title}》（${f.status}｜埋设：${fPlant}${fPay ? ' → 回收：' + fPay : ''}）：${String(f.content || '').replace(/\n/g, ' ').slice(0, 180)}`);
    }
  }

  /* 时间线：上一章故事事件 + 动态年份匹配的史实锚点 */
  const storyPrev = timeline.filter((x) => ['正文', '摘要'].includes(x.source) && x.chapterId && prevCh && x.chapterId === prevCh.id);
  const yearHits = [...new Set([...hay.matchAll(/(16[2-6]\d)/g)].map((m) => Number(m[1])))];
  const refYears = yearHits.length
    ? yearHits
    : curChNo > 0 && curChNo <= 30
    ? [1621, 1622, 1623, 1624]
    : [1621, 1622, 1623, 1624, 1625];
  const hist = timeline.filter((x) => {
    if (['正文', '摘要'].includes(x.source)) return false;
    const txt = String(x.date || '') + String(x.title || '');
    const yrs = [...txt.matchAll(/(16[2-6]\d)/g)].map((m) => Number(m[1]));
    return yrs.some((y) => refYears.some((ry) => Math.abs(y - ry) <= 1));
  });
  if (storyPrev.length || hist.length) {
    out.push('', '## 时间线锚点（史实是硬边界；故事线是上一章已发生的事）');
    for (const x of hist.slice(0, 6)) out.push(`- [史实 ${x.date || ''}] ${x.title}${x.content ? '：' + String(x.content).replace(/\n/g, ' ').slice(0, 140) : ''}`);
    for (const x of storyPrev.slice(0, 8)) out.push(`- [上一章已发生 ${x.date || ''}${x.place ? ' · ' + x.place : ''}] ${x.title}${x.content ? '：' + String(x.content).replace(/\n/g, ' ').slice(0, 120) : ''}`);
  }

  /* 状态记忆 + 剧情决策/硬事实记忆 */
  const stateMem = memory.filter((m) => m.type === '角色状态' && (hay.includes('崔源') ? String(m.title || '').includes('崔源') || /崔源/.test(String(m.content || '')) : cast.some(({ c }) => String(m.title || '').includes(c.name))));
  const ruleMem = memory.filter((m) => m.type === '剧情决策' || (m.type === '章节摘要' && /硬事实|清单/.test(String(m.title || ''))));
  const pickedRules = ruleMem
    .map((m) => {
      let score = 0;
      const mt = String(m.title || '') + ' ' + String(m.content || '');
      if (/硬事实|清单/.test(String(m.title || ''))) score += 4;
      if (curChNo > 0 && curChNo <= 30 && /卷一|前30章/.test(String(m.title || ''))) score += 3;
      for (const { c } of cast) if (c.name && mt.includes(c.name)) score += 1.5;
      if (/核心台词|历史人物|李素商/.test(String(m.title || ''))) score += 1;
      return { m, score };
    })
    .filter((x) => x.score >= 1.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (stateMem.length || pickedRules.length) {
    out.push('', '## 当前状态与剧情决策记忆（人物状态与硬事实以此为准；如与上一章结尾原文冲突，以上一章结尾原文为准）');
    for (const m of stateMem.slice(0, 4)) out.push(`- [${m.type}] ${m.title}：${String(m.content || '').replace(/\s+/g, ' ').slice(0, 450)}`);
    for (const { m } of pickedRules) out.push(`- [${m.type}] ${m.title}：${String(m.content || '').replace(/\s+/g, ' ').slice(0, 450)}`);
  }

  /* 硬数字与动态算术核对（不写死利率，完全按当前章节与记忆原文由代码计算） */
  const arithmeticText = [
    ch && (ch.outline || ch.summary),
    prevCh && (prevCh.outline || prevCh.summary),
    ...stateMem.map((m) => m.content || ''),
    extraText,
  ].filter(Boolean).join('\n');
  const arithmeticHints = extractArithmeticHints(arithmeticText);

  out.push(
    '',
    '## 硬事实与算术规则（必须遵守）',
    '- 银钱换算（如无本书另行设定）：1 两 = 10 钱 = 100 分 = 1000 文。',
    '- **严禁现场心算编精确数字**：钱数、物价、人数、期限、时辰一律以本章细纲、上一章事实快照和上一章结尾原文为准；如出现下方代码预计算结果，以预计算为准。细纲没给精确数字的，宁可用模糊说法（"几十文""几钱银子"），绝不乱编精确数字。',
    '- 上一章没做过的事（拿钱、见人、答应条件、说过的话）不能当成已发生；上一章做过的事不能写反。人物“谁知道什么”严格按上一章快照与结尾来。',
    '- 只写细纲给的事件与人物；不新增会推动主线的重要人物、新地名、新设定。日常小人物可点一笔带过。'
  );
  if (arithmeticHints.length) {
    out.push('- 【代码预计算核对】', ...arithmeticHints.map((h) => `  · ${h}`));
  }

  /* 文风锚点：从本书已写章节抽 5 段做句长/比例参照（不指章节名、打乱拼接，只供模仿手感，禁止抄句子） */
  const styled = (chapters || []).filter((c) => c && String(c.id) !== String(chapterId) && countWords(c.content || '') >= 800);
  if (styled.length) {
    const all = styled.map((c) => String(c.content || '')).join('\n\n');
    const sents = all.split(/[。！？\n]+/).map((x) => x.replace(/\s/g, '')).filter((x) => x.length >= 4);
    const cuts = [12, 20, 30, 45];
    const hist = [0, 0, 0, 0, 0];
    for (const x of sents) {
      let i = 0;
      while (i < cuts.length && x.length >= cuts[i]) i++;
      hist[i]++;
    }
    const n = sents.length || 1;
    const pct = hist.map((x) => Math.round((x / n) * 100));
    const paras = all.split(/\n+/).map((x) => x.trim()).filter((x) => x.length >= 16 && x.length <= 180);
    const picked = [];
    for (let k = 0; k < 5 && paras.length; k++) {
      const idx = Math.floor(((k + 0.5) * paras.length) / 5) % paras.length;
      picked.push(paras[idx]);
    }
    let exemplar = picked.join('\n\n');
    if (exemplar.length > 1100) exemplar = exemplar.slice(0, 1100).replace(/[^。！？\n]*$/, '');
    out.push(
      '',
      '## 文风锚点（取自本书已写章节的真实文段；只学手感，禁止抄其中任何句子、人名、物件和情节）',
      `- 句长参照：短句(≤11字) ${pct[0]}% · 11—19字 ${pct[1]}% · 20—29字 ${pct[2]}% · 30—44字 ${pct[3]}% · ≥45字 ${pct[4]}%（约 ${styled.length} 章样本）`,
      '<<<文风样本开始>>>',
      exemplar,
      '<<<文风样本结束>>>'
    );
  }

  return out.join('\n');
}

/* ------------------------------ 结构化状态快照格式化 ------------------------------ */
export function formatStateSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return '（无快照）';
  const lines = [];
  if (snap.time) lines.push(`- 结束时间：${snap.time}`);
  if (snap.location) lines.push(`- 结束地点：${snap.location}`);
  if (snap.cashOnHand) lines.push(`- 主角手头银钱：${snap.cashOnHand}`);
  if (Array.isArray(snap.debts) && snap.debts.length) lines.push(`- 债务与期限：${snap.debts.join('；')}`);
  if (Array.isArray(snap.keyItems) && snap.keyItems.length) lines.push(`- 关键物件归属：${snap.keyItems.join('；')}`);
  if (Array.isArray(snap.characters) && snap.characters.length) {
    lines.push('- 在场/相关人物状态与认知：');
    for (const c of snap.characters.slice(0, 12)) {
      if (!c || !c.name) continue;
      const bits = [
        c.status ? `状态:${c.status}` : '',
        c.location ? `位置:${c.location}` : '',
        c.injuries ? `伤病:${c.injuries}` : '',
        c.knows ? `已知:${c.knows}` : '',
        c.wants ? `当前目标:${c.wants}` : '',
      ].filter(Boolean);
      lines.push(`  · ${c.name}｜${bits.join(' / ')}`);
    }
  }
  if (Array.isArray(snap.openCommitments) && snap.openCommitments.length) {
    lines.push(`- 未结承诺/倒计时：${snap.openCommitments.join('；')}`);
  }
  if (snap.summaryDelta) lines.push(`- 本章局面变化：${snap.summaryDelta}`);
  return lines.join('\n') || JSON.stringify(snap);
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
