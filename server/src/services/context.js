// 上下文包 / 导出文本的拼装逻辑（服务端）
import { countWords, dateStr } from '../utils.js';
import { buildStyleProfile } from './qualityGate.js';
import { buildLayeredMemoryBlock } from './memoryEngine.js';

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

export {
  WRITE_CTX_BUDGET,
  clearWriteContextCache,
  buildChapterPack,
  renderPackText,
  buildWriteContextWithMeta,
  buildWriteContext,
  formatStateSnapshot,
  extractArithmeticHints,
} from './chapterPack.js';
