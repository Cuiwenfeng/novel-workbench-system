// 总纲解析器 v7（完全兼容 v6.0 与 v7.0 爆款争霸版）：
// 把《晚明金融海商》总纲（Markdown）解析为结构化数据，供 OutlineView 可视化作战台使用
// 纯函数、无依赖；前端 OutlineView 与 Node 测试共用

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

const RE_PART = /^第([一二三四五六七八九十]+)编[\s\u3000]+(.+)$/;
const RE_VOL = /^卷([一二三四五六])[\s\u3000]+(.+?)（(\d{4})\s*[—\-–~至]\s*(\d{4})\s*[｜|丨]\s*(\d+)\s*章）\s*$/;
const RE_STAGE = /^阶段([一二三四五六七八九十]+)[\s\u3000]+(.+?)（第\s*(\d+)\s*[—\-–~至]\s*(\d+)\s*章）\s*$/;
const RE_UNIT = /^\*\*(\d+)-(\d+)[\s\u3000]+(.+?)（第\s*(\d+)\s*[—\-–~至]\s*(\d+)\s*章）\*\*\s*$/;
const RE_UNIT_FIELD = /^([\u4e00-\u9fff／/]{2,10})(?:（[^）]*）)?[：:]\s*(.*)$/;
const RE_CH = /^第(\d+)章[\s\u3000]+(.+)$/;
const RE_CH_FIELD = /^\*\*([^*]{1,12})\*\*[：:]\s*(.*)$/;
const RE_CORE = /^\d+[.、]\s*\*\*(.+?)\*\*\s*(.*)$/;
const RE_TASK = /^(?:\*\*)?阶段任务(?:\*\*)?[：:]\s*(.*)$/;
const RE_RANGE = /^(\d+)\s*[—\-–~至]\s*(\d+)$/;
const RE_TABLE_LINE = /^\|.*\|$/;
const RE_FIGURE = /^FIGURE::(.+?)\|\|(.*)$/;
const UNIT_FIELD_KEYS = [
  '情节', '爽点', '兑付', '钩子', '史锚', '伏笔', '代价',
  '备注', '说明', '看点', '痛点', '名场面', '节奏', '情绪',
];

function norm(line) {
  return String(line || '')
    .replace(/\r/g, '')
    .replace(/\t/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/\s+$/, '');
}

function splitCells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function stripMd(s) {
  return String(s || '').replace(/\*\*/g, '').replace(/`/g, '').trim();
}

/* ---------------- 通用 Markdown 块解析（段落 / 表格 / 引用 / 列表 / 图） ---------------- */
export function parseBlocks(rawLines) {
  const blocks = [];
  const lines = (rawLines || []).map(norm);
  let i = 0;
  const isSep = (cells) => cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i++;
      continue;
    }
    const fm = line.match(RE_FIGURE);
    if (fm) {
      const src = fm[1].trim();
      blocks.push({ t: 'figure', src, file: src.split('/').pop(), caption: fm[2].trim() });
      i++;
      continue;
    }
    if (RE_TABLE_LINE.test(line)) {
      const rows = [];
      while (i < lines.length && RE_TABLE_LINE.test(lines[i].trim())) {
        rows.push(splitCells(lines[i]));
        i++;
      }
      const body = rows.filter((r, idx) => !(idx === 1 && isSep(r)));
      const headers = body.shift() || [];
      blocks.push({ t: 'table', headers, rows: body });
      continue;
    }
    if (/^>\s?/.test(line)) {
      const ql = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        ql.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ t: 'quote', lines: ql });
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ''));
        i++;
      }
      blocks.push({ t: 'ul', items });
      continue;
    }
    if (/^\d+[.、]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+[.、]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+[.、]\s+/, ''));
        i++;
      }
      blocks.push({ t: 'ol', items });
      continue;
    }
    if (/^-{3,}$/.test(line)) {
      i++;
      continue;
    }
    blocks.push({ t: 'p', v: line });
    i++;
  }
  return blocks;
}

/* ---------------- 从已解析的编/节中抽取专项作战台数据 ---------------- */
function findSection(parts, test) {
  for (const p of parts) {
    for (const s of p.sections || []) {
      if (test(s, p)) return s;
    }
  }
  return null;
}

function firstTable(sec) {
  if (!sec || !sec.blocks) return null;
  return sec.blocks.find((b) => b.t === 'table') || null;
}

function extractLabeledTables(sec) {
  if (!sec || !sec.blocks) return [];
  const out = [];
  let label = '';
  for (const b of sec.blocks) {
    if (b.t === 'p' && /^\*\*[^*]+\*\*[：:]?$/.test(b.v.trim())) {
      label = stripMd(b.v).replace(/[：:]$/, '');
      continue;
    }
    if (b.t === 'table') {
      out.push({ label: label || '数据表', headers: b.headers, rows: b.rows });
      label = '';
    }
  }
  return out;
}

function extractDontWrites(sec) {
  if (!sec || !sec.blocks) return { title: '', items: [], mode: 'rules' };
  let armed = false;
  let title = '';
  let mode = 'rules';
  for (const b of sec.blocks) {
    if (b.t === 'p' && /科技攀爬法则/.test(b.v)) {
      armed = true;
      title = stripMd(b.v).replace(/[：:]$/, '');
      mode = 'tech';
      continue;
    }
    if (b.t === 'p' && /四个不能写/.test(b.v)) {
      armed = true;
      title = '四个绝对不能写（历史铁律）';
      mode = 'ban';
      continue;
    }
    if (armed && b.t === 'ul') return { title, items: b.items, mode };
  }
  return { title, items: [], mode };
}

function extractTimeNotes(sec) {
  if (!sec || !sec.blocks) return [];
  let armed = false;
  for (const b of sec.blocks) {
    if (b.t === 'p' && /时间处理/.test(b.v)) {
      armed = true;
      continue;
    }
    if (armed && b.t === 'ul') return b.items;
  }
  return [];
}

function extractMeta(parts) {
  const meta = { positioning: '', subtitle: '', tagline: '', scale: '', version: '' };
  const p1 = parts[0];
  if (p1 && p1.preambleLines) {
    for (const raw of p1.preambleLines) {
      const q = raw.replace(/^>\s?/, '').trim();
      const mp = q.match(/^定位[：:]\s*(.*)$/);
      const ms = q.match(/^副标(?:参考)?[：:]\s*(.*)$/);
      const mt = q.match(/^一句话[：:]\s*(.*)$/);
      const mc = q.match(/^体量[：:]\s*(.*)$/);
      if (mp) meta.positioning = mp[1].trim();
      if (ms) meta.subtitle = ms[1].trim();
      if (mt) meta.tagline = mt[1].trim();
      if (mc) meta.scale = mc[1].trim();
    }
  }
  if (/v7/i.test(meta.positioning) || /爆款/.test(meta.positioning)) meta.version = 'v7.0';
  else if (parts.length) meta.version = 'v6.0';
  return meta;
}

/* ---------------- 主解析 ---------------- */
export function parseOutline(mdText) {
  const raw = String(mdText || '').replace(/\r\n/g, '\n').split('\n').map(norm);

  const parts = [];
  const volumes = [];
  const groups30 = [];
  const chapters30 = [];

  let part = null;
  let sec = null;
  let vol = null;
  let subMode = '';
  let stage = null;
  let unit = null;
  let ch = null;
  let volOther = null;

  const finishSec = () => {
    if (sec) {
      sec.blocks = parseBlocks(sec._lines || []);
      delete sec._lines;
    }
  };

  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    const t = line.trim();

    // 一级标题：# 第X编　标题
    if (t.startsWith('# ')) {
      const m = t.slice(2).trim().match(RE_PART);
      if (m) {
        finishSec();
        const noCn = m[1];
        const no = CN_NUM[noCn] || parts.length + 1;
        const kind = no === 4 ? 'volumes' : no === 5 ? 'chapters' : 'sections';
        part = { no, noCn, title: m[2].trim(), kind, sections: [], preambleLines: [] };
        parts.push(part);
        sec = null;
        vol = null;
        subMode = '';
        stage = null;
        unit = null;
        ch = null;
      }
      continue;
    }
    if (!part) continue;
    if (!t) continue;

    // 二级标题 ##
    if (t.startsWith('## ')) {
      const title = t.slice(3).trim();

      if (part.kind === 'volumes') {
        const mv = title.match(RE_VOL);
        if (mv) {
          vol = {
            index: Number(CN_NUM[mv[1]] || volumes.length + 1),
            name: '卷' + mv[1],
            title: mv[2].trim(),
            from: Number(mv[3]),
            to: Number(mv[4]),
            chapters: Number(mv[5]),
            space: '',
            oneLine: '',
            power: '',
            core: [],
            coreIntro: '',
            stageTable: null,
            stages: [],
            ending: null,
            extra: [],
          };
          volumes.push(vol);
          subMode = '';
          stage = null;
          unit = null;
          volOther = null;
          continue;
        }
        if (vol && volOther) volOther.lines.push(t);
        continue;
      }

      if (part.kind === 'chapters') {
        if (/^三十章分布/.test(title)) {
          subMode = 'groups30';
          ch = null;
          continue;
        }
        const mc = title.match(RE_CH);
        if (mc) {
          ch = { no: Number(mc[1]), title: mc[2].trim(), fields: [] };
          chapters30.push(ch);
          subMode = '';
          continue;
        }
        finishSec();
        sec = { title, _lines: [] };
        part.sections.push(sec);
        ch = null;
        continue;
      }

      // 通用编：新节
      finishSec();
      sec = { title, _lines: [] };
      part.sections.push(sec);
      continue;
    }

    // 三级标题 ###（只在第四编卷内）
    if (part.kind === 'volumes' && vol && t.startsWith('### ')) {
      const title = t.slice(4).trim();
      unit = null;
      stage = null;
      volOther = null;
      if (/^核心矛盾/.test(title)) {
        subMode = 'core';
        continue;
      }
      if (/^阶段总表/.test(title)) {
        subMode = 'stageTable';
        vol._stageTableLines = [];
        continue;
      }
      if (/^卷末结算/.test(title)) {
        subMode = 'ending';
        vol._endingLines = [];
        continue;
      }
      const ms = title.match(RE_STAGE);
      if (ms) {
        stage = {
          no: ms[1],
          order: CN_NUM[ms[1]] || vol.stages.length + 1,
          name: ms[2].trim(),
          from: Number(ms[3]),
          to: Number(ms[4]),
          task: '',
          units: [],
          notes: [],
        };
        vol.stages.push(stage);
        subMode = 'stage';
        continue;
      }
      volOther = { title, lines: [] };
      vol.extra.push(volOther);
      subMode = 'other';
      continue;
    }

    // ---------- 第四编：卷内内容 ----------
    if (part.kind === 'volumes' && vol) {
      if (/^>\s?/.test(t)) {
        const q = t.replace(/^>\s?/, '');
        const ms = q.match(/^空间[：:]\s*(.*)$/);
        if (ms) {
          vol.space = ms[1].trim();
          continue;
        }
        const mo = q.match(/^一句话[：:]\s*(.*)$/);
        if (mo) {
          vol.oneLine = mo[1].trim();
          continue;
        }
        const mp = q.match(/^争霸体量[：:]\s*(.*)$/);
        if (mp) {
          vol.power = mp[1].trim();
          continue;
        }
        continue;
      }

      if (subMode === 'core') {
        const mc = t.match(RE_CORE);
        if (mc) {
          vol.core.push({ lead: mc[1].replace(/\*\*/g, '').trim(), text: mc[2].trim() });
        } else if (/^\d+[.、]\s+/.test(t)) {
          vol.core.push({ lead: '', text: t.replace(/^\d+[.、]\s+/, '').replace(/\*\*/g, '') });
        } else if (vol.core.length) {
          const last = vol.core[vol.core.length - 1];
          last.text = (last.text ? last.text + ' ' : '') + t;
        } else {
          vol.coreIntro = (vol.coreIntro ? vol.coreIntro + ' ' : '') + t;
        }
        continue;
      }

      if (subMode === 'stageTable') {
        vol._stageTableLines.push(t);
        continue;
      }
      if (subMode === 'ending') {
        vol._endingLines.push(t);
        continue;
      }
      if (subMode === 'other' && volOther) {
        volOther.lines.push(t);
        continue;
      }

      if (subMode === 'stage' && stage) {
        const mt = t.match(RE_TASK);
        if (mt) {
          if (!unit) stage.task = (stage.task ? stage.task + ' ' : '') + mt[1].trim();
          else unit.fields.push({ k: '阶段任务', v: mt[1].trim() });
          continue;
        }
        const mu = t.match(RE_UNIT);
        if (mu) {
          unit = {
            code: `${mu[1]}-${mu[2]}`,
            name: mu[3].trim(),
            from: Number(mu[4]),
            to: Number(mu[5]),
            fields: [],
          };
          stage.units.push(unit);
          continue;
        }
        const mf = t.match(RE_UNIT_FIELD);
        if (mf && unit) {
          const rawKey = mf[1].split(/[／/]/)[0].trim();
          if (UNIT_FIELD_KEYS.includes(rawKey)) {
            unit.fields.push({ k: rawKey, v: mf[2].trim() });
            continue;
          }
        }
        if (unit) {
          if (unit.fields.length) {
            const lf = unit.fields[unit.fields.length - 1];
            lf.v = (lf.v ? lf.v + ' ' : '') + t;
          } else {
            unit.fields.push({ k: '说明', v: t });
          }
        } else {
          stage.notes.push(t);
        }
        continue;
      }
      continue;
    }

    // ---------- 第五编：三十章分布表格 & 30 章字段 ----------
    if (part.kind === 'chapters') {
      if (subMode === 'groups30') {
        (part._groupLines = part._groupLines || []).push(t);
        continue;
      }
      if (ch) {
        const mf = t.match(RE_CH_FIELD);
        if (mf) {
          const rawKey = mf[1].trim().split(/[／/]/)[0].trim();
          ch.fields.push({ k: rawKey || mf[1].trim(), v: mf[2].trim() });
        } else if (ch.fields.length) {
          const lf = ch.fields[ch.fields.length - 1];
          lf.v = (lf.v ? lf.v + ' ' : '') + t;
        } else {
          ch.fields.push({ k: '说明', v: t });
        }
        continue;
      }
      if (sec) sec._lines.push(t);
      else part.preambleLines.push(t);
      continue;
    }

    // ---------- 通用编（1/2/3/6）----------
    if (sec) sec._lines.push(t);
    else part.preambleLines.push(t);
  }
  finishSec();

  // ---------- 后处理：卷的阶段总表 / 卷末结算 / 卷内未识别子节 ----------
  for (const v of volumes) {
    if (v._stageTableLines && v._stageTableLines.length) {
      const bl = parseBlocks(v._stageTableLines).filter((b) => b.t === 'table')[0];
      v.stageTable = bl || null;
      delete v._stageTableLines;
    }
    if (v._endingLines && v._endingLines.length) {
      const bl = parseBlocks(v._endingLines).filter((b) => b.t === 'table')[0];
      v.ending = bl || null;
      delete v._endingLines;
    }
    v.extra = (v.extra || []).map((e) => ({ title: e.title, blocks: parseBlocks(e.lines) }));
  }

  // ---------- 后处理：三十章分布表 → groups30 ----------
  for (const p of parts) {
    if (!p._groupLines || !p._groupLines.length) continue;
    const tbl = parseBlocks(p._groupLines).filter((b) => b.t === 'table')[0];
    if (tbl) {
      for (const r of tbl.rows) {
        const range = String(r[1] || '');
        const rg = range.match(RE_RANGE);
        if (!rg) continue;
        groups30.push({
          name: stripMd(r[0] || ''),
          range,
          from: Number(rg[1]),
          to: Number(rg[2]),
          func: String(r[2] || ''),
          mood: String(r[3] || ''),
        });
      }
    }
    delete p._groupLines;
  }
  groups30.sort((a, b) => a.from - b.from);
  chapters30.sort((a, b) => a.no - b.no);

  // ---------- 后处理：提取作战台专项结构（兼容 v6 / v7） ----------
  const meta = extractMeta(parts);
  const upgradeSec = findSection(parts, (s) => /争霸升级阶梯/.test(s.title));
  const upgradeTable = firstTable(upgradeSec);
  const engineSec = findSection(parts, (s) => /爆款四引擎/.test(s.title));
  const engines = engineSec ? (engineSec.blocks.find((b) => b.t === 'ol') || { items: [] }).items : [];
  const highlightSec = findSection(parts, (s) => /名场面/.test(s.title));
  const highlightTable = firstTable(highlightSec);
  const highlights = highlightTable
    ? highlightTable.rows.map((r) => ({
        code: stripMd(r[0]),
        pos: stripMd(r[1]),
        title: stripMd(r[2]),
        visual: stripMd(r[3]),
        quote: stripMd(r[4]),
      }))
    : [];

  const foreshadowSec = findSection(parts, (s) => /跨卷伏笔/.test(s.title));
  const foreshadowTable = firstTable(foreshadowSec);
  const foreshadows = foreshadowTable
    ? foreshadowTable.rows.map((r) => ({
        code: stripMd(r[0]),
        title: stripMd(r[1]),
        plant: stripMd(r[2]),
        echo: stripMd(r[3]),
        payoff: stripMd(r[4]),
      }))
    : [];

  const histTimelineSec = findSection(parts, (s) => /史实年表/.test(s.title));
  const histTimeline = firstTable(histTimelineSec);
  const rulePack = extractDontWrites(histTimelineSec);
  const dontWrites = rulePack.items;
  const ruleTitle = rulePack.title;
  const ruleMode = rulePack.mode;
  const timeNotes = extractTimeNotes(histTimelineSec);

  const histPeopleSec = findSection(parts, (s) => /历史人物使用表/.test(s.title));
  const histPeople = firstTable(histPeopleSec);

  const hardSec = findSection(parts, (s) => /硬边界|技术攀爬|科技攀爬/.test(s.title));
  const hardTables = extractLabeledTables(hardSec);

  const bannedSec = findSection(parts, (s) => /禁用词/.test(s.title));
  const bannedWords = firstTable(bannedSec);

  const dataSec = findSection(parts, (s) => /数据核对表/.test(s.title));
  const dataTables = extractLabeledTables(dataSec);

  // ---------- 统计 ----------
  let stageCount = 0;
  let unitCount = 0;
  let coolUnits = 0;
  let costUnits = 0;
  let anchorUnits = 0;
  let tableCount = 0;
  let figureCount = 0;
  const countBlocks = (blocks) => {
    for (const b of blocks || []) {
      if (b.t === 'table') tableCount++;
      if (b.t === 'figure') figureCount++;
    }
  };
  for (const v of volumes) {
    stageCount += v.stages.length;
    for (const s of v.stages) {
      unitCount += s.units.length;
      for (const u of s.units) {
        if (u.fields.some((f) => f.k === '爽点')) coolUnits++;
        if (u.fields.some((f) => f.k === '代价')) costUnits++;
        if (u.fields.some((f) => f.k === '史锚')) anchorUnits++;
      }
    }
    if (v.stageTable) tableCount++;
    if (v.ending) tableCount++;
    for (const e of v.extra) countBlocks(e.blocks);
  }
  for (const p of parts) {
    for (const s of p.sections) countBlocks(s.blocks);
  }

  const stats = {
    parts: parts.length,
    sections: parts.reduce((n, p) => n + p.sections.length, 0) + volumes.reduce((n, v) => n + v.stages.length, 0) + chapters30.length,
    volumes: volumes.length,
    stages: stageCount,
    units: unitCount,
    coolUnits,
    costUnits,
    anchorUnits,
    chapters30: chapters30.length,
    groups30: groups30.length,
    highlights: highlights.length,
    foreshadows: foreshadows.length,
    histPeople: histPeople ? histPeople.rows.length : 0,
    tables: tableCount,
    figures: figureCount,
    totalChapters: volumes.reduce((n, v) => n + (v.chapters || 0), 0),
    chars: String(mdText || '').replace(/\s/g, '').length,
  };

  return {
    meta,
    engines,
    upgradeTable,
    parts,
    volumes,
    groups30,
    chapters30,
    highlights,
    foreshadows,
    histTimeline,
    dontWrites,
    ruleTitle,
    ruleMode,
    timeNotes,
    histPeople,
    hardTables,
    bannedWords,
    dataTables,
    stats,
  };
}

export default parseOutline;
