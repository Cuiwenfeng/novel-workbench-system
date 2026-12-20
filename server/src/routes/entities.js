import { Router } from 'express';
import { Chapter, Character, Setting, Timeline, Foreshadow, LibraryItem, Memory } from '../models.js';
import { asyncH, HttpError, countWords, dateStr, toNum } from '../utils.js';

// 挂在 /api/projects/:pid 下，继承父级路由参数
const router = Router({ mergeParams: true });

const EXCLUDE = new Set(['_id', 'projectId', 'createdAt', 'updatedAt', '__v']);
function editableKeys(Model) {
  return Object.keys(Model.schema.paths).filter((k) => !EXCLUDE.has(k));
}

const CHAPTER_STATUS = ['草稿', '修订', '定稿'];

/* ------------------------------ 通用实体 CRUD 工厂 ------------------------------ */
const ENTITIES = [
  { path: 'characters', Model: Character, sort: { createdAt: 1, _id: 1 } },
  { path: 'settings', Model: Setting, sort: { createdAt: 1, _id: 1 } },
  { path: 'timeline', Model: Timeline, sort: { createdAt: 1, _id: 1 } },
  { path: 'foreshadow', Model: Foreshadow, sort: { createdAt: 1, _id: 1 } },
  { path: 'library', Model: LibraryItem, sort: { createdAt: 1, _id: 1 } },
  { path: 'memory', Model: Memory, sort: { date: -1, createdAt: -1, _id: -1 } },
];

function registerEntity({ path, Model, sort }) {
  const keys = editableKeys(Model);
  const getPid = (req) => req.project._id;

  router.get(
    `/${path}`,
    asyncH(async (req, res) => {
      const docs = await Model.find({ projectId: getPid(req) }).sort(sort);
      res.json(docs.map((d) => d.toJSON()));
    })
  );

  router.get(
    `/${path}/:id`,
    asyncH(async (req, res) => {
      const doc = await Model.findOne({ _id: req.params.id, projectId: getPid(req) });
      if (!doc) throw new HttpError(404, '记录不存在');
      res.json(doc.toJSON());
    })
  );

  router.post(
    `/${path}`,
    asyncH(async (req, res) => {
      const body = req.body || {};
      const payload = { projectId: getPid(req) };
      for (const k of keys) {
        if (body[k] !== undefined) payload[k] = body[k];
      }
      if (path === 'memory' && !payload.date) payload.date = dateStr();
      const doc = await Model.create(payload);
      res.status(201).json(doc.toJSON());
    })
  );

  router.patch(
    `/${path}/:id`,
    asyncH(async (req, res) => {
      const body = req.body || {};
      const doc = await Model.findOne({ _id: req.params.id, projectId: getPid(req) });
      if (!doc) throw new HttpError(404, '记录不存在');
      for (const k of keys) {
        if (body[k] !== undefined) doc[k] = body[k];
      }
      await doc.save();
      res.json(doc.toJSON());
    })
  );

  router.delete(
    `/${path}/:id`,
    asyncH(async (req, res) => {
      const doc = await Model.findOneAndDelete({ _id: req.params.id, projectId: getPid(req) });
      if (!doc) throw new HttpError(404, '记录不存在');
      res.json({ ok: true, id: String(doc._id) });
    })
  );
}

ENTITIES.forEach(registerEntity);

/* ------------------------------ 章节（特殊：字数统计 + 每日码字累计 + 引用清理） ------------------------------ */
router.get(
  '/chapters',
  asyncH(async (req, res) => {
    const docs = await Chapter.find({ projectId: req.project._id }).select('-discussions').sort({ order: 1, createdAt: 1, _id: 1 });
    res.json(docs.map((d) => d.toJSON()));
  })
);

router.post(
  '/chapters',
  asyncH(async (req, res) => {
    const body = req.body || {};
    const pid = req.project._id;
    const last = await Chapter.findOne({ projectId: pid }).sort({ order: -1, createdAt: -1 });
    const content = String(body.content || '');
    const doc = await Chapter.create({
      projectId: pid,
      title: String(body.title || '').trim() || '新章节',
      status: CHAPTER_STATUS.includes(body.status) ? body.status : '草稿',
      summary: String(body.summary || ''),
      content,
      wordCount: countWords(content),
      order: (last && Number.isFinite(last.order) ? last.order : 0) + 1,
    });
    res.status(201).json(doc.toJSON());
  })
);

router.patch(
  '/chapters/:id',
  asyncH(async (req, res) => {
    const body = req.body || {};
    const project = req.project;
    const doc = await Chapter.findOne({ _id: req.params.id, projectId: project._id }).select('-discussions');
    if (!doc) throw new HttpError(404, '章节不存在');

    if (body.content !== undefined) {
      const content = String(body.content);
      const oldWc = doc.wordCount || 0;
      const newWc = countWords(content);
      const delta = newWc - oldWc;
      doc.content = content;
      doc.wordCount = newWc;
      if (delta !== 0) {
        const log = { ...(project.dailyLog || {}) };
        const k = dateStr();
        log[k] = Math.max(0, (Number(log[k]) || 0) + delta);
        project.dailyLog = log;
        project.markModified('dailyLog');
        await project.save();
      }
    }
    if (body.title !== undefined) {
      const t = String(body.title).trim();
      if (t) doc.title = t;
    }
    if (body.status !== undefined && CHAPTER_STATUS.includes(body.status)) doc.status = body.status;
    if (body.summary !== undefined) doc.summary = String(body.summary);
    if (body.writingPlan !== undefined) doc.writingPlan = String(body.writingPlan);
    if (body.order !== undefined) doc.order = toNum(body.order, doc.order);
    await doc.save();

    res.json({ item: doc.toJSON(), dailyLog: project.dailyLog || {} });
  })
);

router.delete(
  '/chapters/:id',
  asyncH(async (req, res) => {
    const pid = req.project._id;
    const doc = await Chapter.findOneAndDelete({ _id: req.params.id, projectId: pid });
    if (!doc) throw new HttpError(404, '章节不存在');
    const idStr = String(doc._id);
    // 清理时间线与伏笔里对本章的引用
    await Promise.all([
      Timeline.updateMany({ projectId: pid, chapterId: idStr }, { $set: { chapterId: '' } }),
      Foreshadow.updateMany({ projectId: pid, plantedChapter: idStr }, { $set: { plantedChapter: '' } }),
      Foreshadow.updateMany({ projectId: pid, payoffChapter: idStr }, { $set: { payoffChapter: '' } }),
    ]);
    res.json({ ok: true, id: idStr });
  })
);

export default router;
