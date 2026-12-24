import { Router } from 'express';
import { loadProjectData } from '../services/data.js';
import { buildContextText, parseMods, buildChapterPack, renderPackText } from '../services/context.js';
import { asyncH, countWords } from '../utils.js';

const router = Router({ mergeParams: true });

// GET /api/projects/:pid/context?chapterId=xxx&mods=meta,memCore,...
router.get(
  '/context',
  asyncH(async (req, res) => {
    const mods = parseMods(req.query.mods);
    const chapterId = String(req.query.chapterId || '');
    const data = await loadProjectData(req.project._id);
    const text = buildContextText(req.project.toJSON(), data, { chapterId, mods });
    const words = countWords(text);
    res.json({
      text,
      wordCount: words,
      tokens: Math.round(words * 0.8),
      chapterId,
      mods,
    });
  })
);

// GET /api/projects/:pid/chapters/:cid/pack?extra=xxx&format=json|text
// 只读：返回「本章章节数据包」（与 /ai/plan /ai/write /ai/rehearse /ai/cross-audit 喂给模型的同一份数据）
// format=text 时直接返回纯文本，供 curl / 前端预览 / 缓存测试用。
router.get(
  '/chapters/:cid/pack',
  asyncH(async (req, res) => {
    const chapterId = String(req.params.cid || '');
    const extraText = String(req.query.extra || '').slice(0, 4000);
    const data = await loadProjectData(req.project._id);
    const exists = (data.chapters || []).some((c) => c.id === chapterId);
    if (!exists) return res.status(404).json({ error: '章节不存在' });
    const pack = buildChapterPack(req.project.toJSON(), data, { chapterId, extraText });
    const text = renderPackText(pack);
    if (String(req.query.format || '') === 'text') return res.type('text/plain; charset=utf-8').send(text);
    const words = countWords(text);
    res.json({
      chapterId: pack.chapterId,
      title: pack.title,
      order: pack.order,
      total: pack.total,
      prevTitle: pack.prevTitle,
      nextTitle: pack.nextTitle,
      budget: pack.budget,
      stats: pack.stats,
      cache: pack.cache,
      sections: pack.sections,
      memoryMeta: pack.memoryMeta,
      text,
      wordCount: words,
      tokens: Math.round(words * 0.8),
    });
  })
);

export default router;
