import { Router } from 'express';
import { Chapter, ChapterRevision, Character, Setting, Timeline, Foreshadow, LibraryItem, Memory } from '../models.js';
import { asyncH, HttpError, countWords, dateStr, toNum } from '../utils.js';
import { getProjectStyle } from '../services/styleGuide.js';
import { runDeterministicLint } from '../services/qualityGate.js';

// 挂在 /api/projects/:pid 下，继承父级路由参数
const router = Router({ mergeParams: true });

const EXCLUDE = new Set(['_id', 'projectId', 'createdAt', 'updatedAt', '__v']);
function editableKeys(Model) {
  return Object.keys(Model.schema.paths).filter((k) => !EXCLUDE.has(k));
}

const CHAPTER_STATUS = ['大纲', '草稿', '修订', '定稿'];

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
      outline: String(body.outline || body.summary || ''),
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

    // 防旧页面缓存覆盖新数据（乐观锁 + 拦截旧版前端 beforeunload 误覆盖）
    const isFullEditorSave =
      body.content !== undefined && body.title !== undefined && body.outline !== undefined && body.summary !== undefined;
    if (body.baseUpdatedAt) {
      const clientTs = Date.parse(body.baseUpdatedAt);
      const dbTs = doc.updatedAt ? new Date(doc.updatedAt).getTime() : 0;
      if (!Number.isNaN(clientTs) && dbTs - clientTs > 1500) {
        throw new HttpError(409, '本章在数据库已有更新，已阻止旧页面覆盖，请刷新页面');
      }
    } else if (isFullEditorSave) {
      throw new HttpError(409, '当前页面版本过旧，已阻止旧稿覆盖，请刷新页面');
    }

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
    if (body.outline !== undefined) doc.outline = String(body.outline);
    if (body.summary !== undefined) doc.summary = String(body.summary);
    if (body.writingPlan !== undefined) doc.writingPlan = String(body.writingPlan);
    if (body.stateSnapshot !== undefined) {
      doc.stateSnapshot = body.stateSnapshot && typeof body.stateSnapshot === 'object' ? body.stateSnapshot : null;
      doc.markModified('stateSnapshot');
    }
    if (body.order !== undefined) doc.order = toNum(body.order, doc.order);
    await doc.save();

    // 保存后轻量巡检（不阻断保存，但把硬伤直接回给调用方；2026-12-31 新增）：
    // 跨章复述（≥18字照抄前文）、模板词、超长句、年代禁忌、相对时间短语
    let lintWarnings = null;
    const dataHints = [];
    if (body.content !== undefined && String(doc.content || '').trim()) {
      try {
        const prevDocs = await Chapter.find({ projectId: project._id, order: { $lt: doc.order } })
          .sort({ order: -1 })
          .limit(3)
          .select('order title content')
          .lean();
        const prevTexts = prevDocs
          .reverse()
          .filter((d) => String(d.content || '').trim())
          .map((d) => ({ order: d.order, title: d.title || '', content: d.content || '' }));
        const style = await getProjectStyle(project._id, project);
        const lint = runDeterministicLint(doc.content, {
          era: project.era,
          style,
          prevTexts,
          chapterDate: doc.stateSnapshot && doc.stateSnapshot.time,
        });
        lintWarnings = {
          highCount: lint.highCount,
          medCount: lint.medCount,
          hits: lint.hits
            .filter((h) => h.severity === 'high' || h.severity === 'med')
            .slice(0, 8)
            .map((h) => ({ severity: h.severity, type: h.type, msg: h.msg })),
          ticTotal: lint.ticTotal,
          longSentenceCount: lint.longSentenceCount,
          relativeTimes: lint.relativeTimes,
        };
      } catch (e) {
        lintWarnings = { error: String((e && e.message) || e) };
      }
    }
    if (String(doc.status || '') === '定稿' && String(doc.content || '').trim()) {
      if (!String(doc.outline || '').trim()) dataHints.push('本章 outline（章纲）为空，定稿前应补齐与正文同版的章纲');
      if (!String(doc.summary || '').trim()) dataHints.push('本章 summary（摘要）为空，写后应回写摘要');
      if (!doc.stateSnapshot) dataHints.push('本章缺 stateSnapshot（事实快照），建议提取后再续写下一章');
    }

    res.json({
      item: doc.toJSON(),
      dailyLog: project.dailyLog || {},
      ...(lintWarnings ? { lintWarnings } : {}),
      ...(dataHints.length ? { dataHints } : {}),
    });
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
      ChapterRevision.deleteMany({ projectId: pid, chapterId: idStr }),
      Timeline.updateMany({ projectId: pid, chapterId: idStr }, { $set: { chapterId: '' } }),
      Foreshadow.updateMany({ projectId: pid, plantedChapter: idStr }, { $set: { plantedChapter: '' } }),
      Foreshadow.updateMany({ projectId: pid, payoffChapter: idStr }, { $set: { payoffChapter: '' } }),
    ]);
    res.json({ ok: true, id: idStr });
  })
);

/* ------------------------------ 章节版本历史 / 快照与回滚 ------------------------------ */
const MAX_REVISIONS_PER_CHAPTER = 25;

router.get(
  '/chapters/:id/revisions',
  asyncH(async (req, res) => {
    const docs = await ChapterRevision.find({ projectId: req.project._id, chapterId: req.params.id })
      .select('label title wordCount createdAt updatedAt')
      .sort({ createdAt: -1, _id: -1 })
      .limit(MAX_REVISIONS_PER_CHAPTER);
    res.json(docs.map((d) => d.toJSON()));
  })
);

router.get(
  '/chapters/:id/revisions/:revId',
  asyncH(async (req, res) => {
    const doc = await ChapterRevision.findOne({ _id: req.params.revId, projectId: req.project._id, chapterId: req.params.id });
    if (!doc) throw new HttpError(404, '版本快照不存在');
    res.json(doc.toJSON());
  })
);

router.post(
  '/chapters/:id/revisions',
  asyncH(async (req, res) => {
    const pid = req.project._id;
    const ch = await Chapter.findOne({ _id: req.params.id, projectId: pid }).select('title content outline summary wordCount');
    if (!ch) throw new HttpError(404, '章节不存在');
    const body = req.body || {};
    const label = String(body.label || '手动快照').trim().slice(0, 60) || '手动快照';
    const content = body.content !== undefined ? String(body.content) : String(ch.content || '');
    const outline = body.outline !== undefined ? String(body.outline) : String(ch.outline || '');
    const summary = body.summary !== undefined ? String(body.summary) : String(ch.summary || '');

    // 若最新一条内容与当前完全一致且标签相同，则跳过重复快照
    const latest = await ChapterRevision.findOne({ projectId: pid, chapterId: req.params.id })
      .sort({ createdAt: -1, _id: -1 })
      .select('content outline summary label');
    if (latest && latest.content === content && String(latest.outline || '') === outline && latest.summary === summary && !body.force) {
      return res.json({ ok: true, skipped: true, item: latest.toJSON() });
    }

    const doc = await ChapterRevision.create({
      projectId: pid,
      chapterId: String(ch._id),
      label,
      title: ch.title,
      content,
      outline,
      summary,
      wordCount: countWords(content),
    });

    // 只保留最近 N 条
    const extras = await ChapterRevision.find({ projectId: pid, chapterId: String(ch._id) })
      .select('_id')
      .sort({ createdAt: -1, _id: -1 })
      .skip(MAX_REVISIONS_PER_CHAPTER);
    if (extras.length) {
      await ChapterRevision.deleteMany({ _id: { $in: extras.map((x) => x._id) } });
    }

    res.status(201).json({ ok: true, skipped: false, item: doc.toJSON() });
  })
);

router.delete(
  '/chapters/:id/revisions/:revId',
  asyncH(async (req, res) => {
    const doc = await ChapterRevision.findOneAndDelete({ _id: req.params.revId, projectId: req.project._id, chapterId: req.params.id });
    if (!doc) throw new HttpError(404, '版本快照不存在');
    res.json({ ok: true, id: String(doc._id) });
  })
);

router.post(
  '/chapters/:id/revisions/:revId/restore',
  asyncH(async (req, res) => {
    const pid = req.project._id;
    const ch = await Chapter.findOne({ _id: req.params.id, projectId: pid }).select('-discussions');
    if (!ch) throw new HttpError(404, '章节不存在');
    const rev = await ChapterRevision.findOne({ _id: req.params.revId, projectId: pid, chapterId: req.params.id });
    if (!rev) throw new HttpError(404, '版本快照不存在');

    // 回滚前先自动备份当前内容，确保随时可再后悔
    if (
      String(ch.content || '') !== String(rev.content || '') ||
      String(ch.outline || '') !== String(rev.outline || '') ||
      String(ch.summary || '') !== String(rev.summary || '')
    ) {
      await ChapterRevision.create({
        projectId: pid,
        chapterId: String(ch._id),
        label: '回滚前自动备份',
        title: ch.title,
        content: String(ch.content || ''),
        outline: String(ch.outline || ''),
        summary: String(ch.summary || ''),
        wordCount: countWords(ch.content),
      });
    }

    ch.content = String(rev.content || '');
    ch.outline = String(rev.outline || '');
    ch.summary = String(rev.summary || '');
    ch.wordCount = countWords(ch.content);
    await ch.save();

    res.json({ ok: true, item: ch.toJSON() });
  })
);

export default router;
