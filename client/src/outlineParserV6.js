// 总纲解析器 v6：把《晚明金融海商》总纲 v6.0 细化版（Markdown）解析为结构化数据
// 结构：# 第X编 → ## 节（第四编为卷、第五编为三十章分布/第N章）→ ### 卷内子节（核心矛盾/阶段总表/阶段X/卷末结算）
// 纯函数、无依赖；前端 OutlineView 与 Node 测试共用

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

const RE_PART = /^第([一二三四五六七八九十]+)编[\s\u3000]+(.+)$/;
const RE_VOL = /^卷([一二三四五六])[\s\u3000]+(.+?)（(\d{4})\s*[—\-–~至]\s*(\d{4})\s*[｜|丨]\s*(\d+)\s*章）\s*$/;
const RE_STAGE = /^阶段([一二三四五六七八九十]+)[\s\u3000]+(.+?)（第\s*(\d+)\s*[—\-–~至]\s*(\d+)\s*章）\s*$/;
const RE_UNIT = /^\*\*(\d+)-(\d+)[\s\u3000]+(.+?)（第\s*(\d+)\s*[—\-–~至]\s*(\d+)\s*章）\*\*\s*$/;
const RE_UNIT_FIELD = /^([\u4e00-\u9fff]{2,6})[：:]\s*(.*)$/;
const RE_CH = /^第(\d+)章[\s\u3000]+(.+)$/;
const RE_CH_FIELD = /^\*\*([^*]{1,10})\*\*[：:]\s*(.*)$/;
const RE_CORE = /^\d+[.、]\s*\*\*(.+?)\*\*\s*(.*)$/;
const RE_TASK = /^(?:\*\*)?阶段任务(?:\*\*)?[：:]\s*(.*)$/;
const RE_RANGE = /^(\d+)\s*[—\-–~至]\s*(\d+)$/;
const RE_TABLE_LINE = /^\|.*\|$/;
const RE_FIGURE = /^FIGURE::(.+?)\|\|(.*)$/;
const UNIT_FIELD_KEYS = ['情节', '兑付', '钩子', '伏笔', '代价', '备注', '说明', '看点', '爽点', '痛点'];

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

/* ---------------- 主解析 ---------------- */
export function parseOutline(mdText) {
  const raw = String(mdText || '').replace(/\r\n/g, '\n').split('\n').map(norm);

  const parts = [];
  const volumes = [];
  const groups30 = [];
  const chapters30 = [];

  let part = null; // { no, noCn, title, kind: 'sections'|'volumes'|'chapters', sections: [] }
  let sec = null; // 通用节 { title, _lines: [] }
  let vol = null; // 当前卷
  let subMode = ''; // 卷内子节：core / stageTable / ending / stage / other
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
        part = { no, noCn, title: m[2].trim(), kind, sections: [] };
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
        if (mf && unit && UNIT_FIELD_KEYS.includes(mf[1])) {
          unit.fields.push({ k: mf[1], v: mf[2].trim() });
          continue;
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
          ch.fields.push({ k: mf[1].trim(), v: mf[2].trim() });
        } else if (ch.fields.length) {
          const lf = ch.fields[ch.fields.length - 1];
          lf.v = (lf.v ? lf.v + ' ' : '') + t;
        } else {
          ch.fields.push({ k: '说明', v: t });
        }
        continue;
      }
      if (sec) sec._lines.push(t);
      continue;
    }

    // ---------- 通用编（1/2/3/6）----------
    if (sec) sec._lines.push(t);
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
          name: String(r[0] || '').replace(/\*\*/g, '').trim(),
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

  // ---------- 统计 ----------
  let stageCount = 0;
  let unitCount = 0;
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
    for (const s of v.stages) unitCount += s.units.length;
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
    chapters30: chapters30.length,
    groups30: groups30.length,
    tables: tableCount,
    figures: figureCount,
    totalChapters: volumes.reduce((n, v) => n + (v.chapters || 0), 0),
    chars: String(mdText || '').replace(/\s/g, '').length,
  };

  return { parts, volumes, groups30, chapters30, stats };
}

export default parseOutline;
