import { Router } from 'express';
import { loadProjectData } from '../services/data.js';
import { buildBookMarkdown, buildMemoryMarkdown } from '../services/context.js';
import { asyncH } from '../utils.js';

const router = Router({ mergeParams: true });

function attachment(res, filename) {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
}

const clean = (list) =>
  list.map((item) => {
    const { projectId, createdAt, updatedAt, ...rest } = item;
    return rest;
  });

/* 导出 JSON（结构与单文件工作台的备份文件兼容，可互相导入） */
router.get(
  '/export/json',
  asyncH(async (req, res) => {
    const p = req.project;
    const data = await loadProjectData(p._id);
    const meta = {
      title: p.title,
      volume: p.volume,
      era: p.era,
      logline: p.logline,
      targetWords: p.targetWords,
      dailyGoal: p.dailyGoal,
      dailyLog: p.dailyLog || {},
    };
    attachment(res, `novel-workbench-${p.title}.json`);
    res.json({
      meta,
      chapters: clean(data.chapters),
      characters: clean(data.characters),
      settings: clean(data.settings),
      timeline: clean(data.timeline),
      foreshadow: clean(data.foreshadow),
      library: clean(data.library),
      memory: clean(data.memory),
    });
  })
);

/* 导出全书 Markdown */
router.get(
  '/export/markdown',
  asyncH(async (req, res) => {
    const p = req.project;
    const data = await loadProjectData(p._id);
    const md = buildBookMarkdown(p.toJSON(), data);
    attachment(res, `${p.title}-${p.volume || '全书'}.md`);
    res.type('text/markdown; charset=utf-8').send(md);
  })
);

/* 导出记忆同步文件（给 WorkBuddy / AI 当长期记忆读） */
router.get(
  '/export/memory',
  asyncH(async (req, res) => {
    const p = req.project;
    const data = await loadProjectData(p._id);
    const md = buildMemoryMarkdown(p.toJSON(), data);
    attachment(res, `MEMORY-${p.title}.md`);
    res.type('text/markdown; charset=utf-8').send(md);
  })
);

/* 导出纯文本 TXT（适合直接上传起点 / 番茄后台或导入阅读器） */
router.get(
  '/export/txt',
  asyncH(async (req, res) => {
    const p = req.project;
    const data = await loadProjectData(p._id);
    const lines = [`《${p.title}》`];
    if (p.volume) lines.push(p.volume);
    if (p.era) lines.push(`时代：${p.era}`);
    lines.push('');
    for (const c of data.chapters || []) {
      const body = String(c.content || '').trim();
      if (!body) continue;
      lines.push('', `=== ${c.title} ===`, '');
      body.split(/\n+/).forEach((para) => {
        const cleanPara = para.trim();
        if (!cleanPara) return;
        lines.push(`　　${cleanPara}`, '');
      });
    }
    attachment(res, `${p.title}-${p.volume || '全书'}.txt`);
    res.type('text/plain; charset=utf-8').send(lines.join('\r\n'));
  })
);

export default router;
