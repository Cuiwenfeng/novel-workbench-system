// 大纲文本解析器：把《晚明金融海商》总纲（docx → 纯文本）解析成「编 / 节 / 六卷 / 首卷 30 章」结构
// 纯函数、无依赖；前端 OutlineView 与 Node 测试共用

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const CHAPTER_FIELDS = ['功能', '情节', '人情锚点', '痛点', '爽点', '钩子'];

const RE_PART = /^第([一二三四五六七八九十]+)编[\s\u3000]+(.+)$/;
const RE_SEC = /^(\d+)\.(\d+)[\s\u3000]+(.+)$/;
const RE_SUBSEC = /^(\d+)\.(\d+)\.(\d+)[\s\u3000]+(.+)$/;
const RE_VOL = /^(\d+)\.(\d+)[\s\u3000]+卷([一二三四五六])[\s\u3000]+(.+?)（(\d{4})\s*[—\-–~至]\s*(\d{4})）\s*$/;
const RE_CH = /^第(\d+)章[\s\u3000]+(.+)$/;
const RE_RANGE = /^(\d+)\s*[—\-–~至]\s*(\d+)$/;
const RE_FIELD = /^([\u4e00-\u9fffA-Za-z／/]{2,8})[：:]\s*(.*)$/;

function clean(line) {
  let s = String(line || '')
    .replace(/\r/g, '')
    .replace(/\t/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b\ufeff]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const mBullet = s.match(/^[·•●▪]\s*(.*)$/);
  if (mBullet) return '· ' + mBullet[1].trim();
  // 列表编号规范化（避开 1.1 / 5.3 这类节号：点后紧跟数字的不动）
  const mNum = s.match(/^(\d+)[.、](?!\d)\s*(.+)$/);
  if (mNum) return `${mNum[1]}. ${mNum[2]}`;
  return s;
}

function compactSpaces(s) {
  return String(s || '')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseOutline(rawText) {
  const rawLines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const lines = rawLines.map((l) => clean(l));

  // ---------- 1) 定位第一编，解析封面与凡例 ----------
  const firstPart = lines.findIndex((l) => RE_PART.test(l));
  const coverRaw = (firstPart > 0 ? lines.slice(0, firstPart) : []).filter(Boolean);
  const dirIdx = coverRaw.findIndex((l) => /^目\s*录$/.test(compactSpaces(l)));
  const guideIdx = coverRaw.findIndex((l) => /^凡\s*例$/.test(compactSpaces(l)));
  const coverEnd = dirIdx >= 0 ? dirIdx : guideIdx >= 0 ? guideIdx : coverRaw.length;
  const coverLines = coverRaw.slice(0, coverEnd);
  const guideLines = guideIdx >= 0 ? coverRaw.slice(guideIdx + 1) : [];

  const cover = {
    bookName: '',
    title: '',
    period: '',
    slogan: '',
    version: '',
    scale: '',
    structure: '',
    date: '',
    guide: guideLines,
    extra: [],
  };
  for (const l of coverLines) {
    const c = compactSpaces(l);
    const noSp = c.replace(/\s+/g, '');
    if (!cover.bookName && /^[\u4e00-\u9fff·]{2,12}$/.test(l) && !/长篇历史小说/.test(noSp)) {
      cover.bookName = l;
      continue;
    }
    if (!cover.title && /总纲/.test(noSp) && !/版本/.test(noSp)) {
      cover.title = noSp;
      continue;
    }
    if (!cover.period && /[—\-–]/.test(c) && /年/.test(c) && /\d{4}/.test(c)) {
      cover.period = c;
      continue;
    }
    if (!cover.slogan && (/(只会|掉进|只认刀)/.test(c) || (c.length >= 10 && c.length <= 36 && !/[：:]/.test(c) && !/^(版|体|结|修)/.test(noSp)))) {
      cover.slogan = c;
      continue;
    }
    if (!cover.version && (/版本/.test(noSp) || /v\s*\d+(\.\d+)*/i.test(c))) {
      const cleaned = c.replace(/^版\s*本\s*/, '').trim();
      if (cleaned) {
        cover.version = cleaned;
        continue;
      }
    }
    if (!cover.scale && (/体量/.test(noSp) || /万字/.test(noSp))) {
      cover.scale = c.replace(/^体\s*量\s*/, '').trim();
      continue;
    }
    if (!cover.structure && (/结构/.test(noSp) || (/编/.test(noSp) && /章/.test(noSp)))) {
      cover.structure = c.replace(/^结\s*构\s*/, '').trim();
      continue;
    }
    if (!cover.date && /修订/.test(noSp)) {
      cover.date = c.replace(/^修\s*订\s*日\s*期\s*/, '').trim();
      continue;
    }
    if (c.length <= 30) cover.extra.push(c);
  }

  // ---------- 2) 逐行状态机 ----------
  const parts = [];
  const volumes = [];
  const chapterGroups = [];
  const firstChapters = [];

  let part = null;
  let sec = null;
  let vol = null;
  let sub = null;
  let ch = null;

  const pushSection = (num, title, kind) => {
    sec = { num, title, lines: [], kind: kind || 'text' };
    if (part) part.sections.push(sec);
    return sec;
  };

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l || i < firstPart) continue;
    let m;

    // 编标题：第X编　标题
    if ((m = l.match(RE_PART))) {
      const noCn = m[1];
      const no = CN_NUM[noCn] || parts.length + 1;
      part = { no, noCn, title: compactSpaces(m[2]), sections: [], preamble: [] };
      parts.push(part);
      sec = null;
      vol = null;
      sub = null;
      ch = null;
      continue;
    }
    if (!part) continue;

    // 卷标题（仅第 5 编）：5.x　卷X　卷名（YYYY—YYYY）
    if (part.no === 5 && (m = compactSpaces(l).match(RE_VOL))) {
      vol = {
        index: Number(m[2]),
        name: '卷' + m[3],
        title: m[4].trim(),
        from: Number(m[5]),
        to: Number(m[6]),
        oneLine: '',
        space: '',
        sections: [],
        lines: [],
      };
      volumes.push(vol);
      sub = null;
      ch = null;
      sec = pushSection(`${m[1]}.${m[2]}`, `${vol.name} · ${vol.title}（${vol.from}—${vol.to}）`, 'volume');
      sec.volume = vol;
      continue;
    }

    // 三级子节（卷内 5.x.y）
    if (vol && part.no === 5 && (m = l.match(RE_SUBSEC))) {
      sub = { num: `${m[1]}.${m[2]}.${m[3]}`, title: compactSpaces(m[4]), lines: [] };
      vol.sections.push(sub);
      continue;
    }

    // 二级节 X.Y（编号需与当前编一致）
    if ((m = l.match(RE_SEC))) {
      const no = Number(m[1]);
      if (no === part.no) {
        const num = `${m[1]}.${m[2]}`;
        const title = compactSpaces(m[3]);
        let kind = 'text';
        if (part.no === 6 && m[2] === '1') kind = 'chapterGroups';
        if (part.no === 6 && m[2] === '2') kind = 'chapterList';
        if (part.no === 5) kind = 'volumeIntro';
        sec = pushSection(num, title, kind);
        vol = null;
        sub = null;
        ch = null;
        continue;
      }
    }

    // 6.2 分章条目：第N章　标题
    if (part.no === 6 && sec && sec.kind === 'chapterList' && (m = l.match(RE_CH))) {
      ch = { no: Number(m[1]), title: compactSpaces(m[2]), blocks: [] };
      firstChapters.push(ch);
      continue;
    }

    // 6.2 条目字段：功能：/ 情节：/ 人情锚点：/ 痛点：/ 爽点：/ 钩子：
    if (ch) {
      const fm = l.match(RE_FIELD);
      if (fm && CHAPTER_FIELDS.includes(fm[1])) {
        ch.blocks.push({ k: fm[1], v: fm[2] || '' });
        continue;
      }
      if (ch.blocks.length) {
        const last = ch.blocks[ch.blocks.length - 1];
        last.v = (last.v ? last.v + ' ' : '') + l;
        continue;
      }
    }

    // 普通内容行
    if (vol) {
      if (sub) {
        sub.lines.push(l);
      } else {
        const c = compactSpaces(l);
        if (/^一句话[：:]/.test(c)) {
          vol.oneLine = c.replace(/^一句话[：:]\s*/, '');
          vol.lines.push(l);
        } else if (/^空间[：:]/.test(c)) {
          vol.space = c.replace(/^空间[：:]\s*/, '');
          vol.lines.push(l);
        } else {
          vol.lines.push(l);
        }
      }
      continue;
    }
    if (sec) {
      sec.lines.push(l);
    } else if (part) {
      part.preamble.push(l);
    }
  }

  // ---------- 3) 6.1 的 30 章分组（每组 4 行：组名 / 1—10 / 内容 / 情绪）----------
  for (const p of parts) {
    for (const s of p.sections) {
      if (s.kind !== 'chapterGroups') continue;
      const arr = s.lines;
      for (let i = 0; i < arr.length; i++) {
        const rg = arr[i].match(RE_RANGE);
        if (!rg) continue;
        const name = i > 0 ? arr[i - 1] : '';
        if (/^\d/.test(name)) continue;
        chapterGroups.push({
          name,
          from: Number(rg[1]),
          to: Number(rg[2]),
          summary: arr[i + 1] || '',
          mood: arr[i + 2] || '',
        });
      }
    }
  }
  chapterGroups.sort((a, b) => a.from - b.from);

  // ---------- 4) 统计 ----------
  let sectionsCount = 0;
  for (const p of parts) sectionsCount += p.sections.length;

  const stats = {
    parts: parts.length,
    sections: sectionsCount,
    volumes: volumes.length,
    chapters: firstChapters.length,
    groups: chapterGroups.length,
    chars: String(rawText || '').replace(/\s/g, '').length,
  };

  return { cover, parts, volumes, chapterGroups, firstChapters, stats };
}

export default parseOutline;
