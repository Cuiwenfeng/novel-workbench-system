import { Router } from 'express';
import { loadProjectData } from '../services/data.js';
import { buildContextText, parseMods } from '../services/context.js';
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

export default router;
