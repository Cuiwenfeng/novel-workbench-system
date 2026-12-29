import { Router } from 'express';
import mongoose from 'mongoose';
import {
  Project, Chapter, Character, Setting, Timeline, Foreshadow, LibraryItem, Memory, CHILD_MODELS,
} from '../models.js';
import { seedProject, clearProjectData, defaultSampleMeta, emptyProjectMeta } from '../seed.js';
import { asyncH, HttpError, countWords, dateStr, toNum } from '../utils.js';
import { loadProject } from '../middleware.js';
import {
  getProjectStyle, saveProjectStyle, resetProjectStyle, cloneProjectStyle,
  PRESET_LABELS, BUILTIN_PRESETS, clearProjectStyleCache,
} from '../services/styleGuide.js';

const router = Router();

const str = (v) => String(v == null ? '' : v);
const pickEnum = (v, list, fb) => (list.includes(v) ? v : fb);
const SETTING_CATS = ['地理', '金融', '海商', '朝廷', '风俗', '器物', '其他'];
const LIB_CATS = ['大纲', '设定', '素材', '史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '其他'];
const MEM_TYPES = ['章节摘要', '世界状态', '角色状态', '剧情决策', '写作约定'];
const CHAPTER_STATUS = ['大纲', '草稿', '修订', '定稿'];
const CHAR_STATUS = ['在场', '离场', '死亡'];
const FS_STATUS = ['未回收', '已回收', '弃用'];

/* ------------------------------ 作品列表（带统计） ------------------------------ */
router.get('/', asyncH(async (req, res) => {
  const docs = await Project.find().sort({ createdAt: 1 });
  if (!docs.length) return res.json([]);
  const ids = docs.map((d) => d._id);
  const [chapAgg, charAgg, fsAgg, memAgg] = await Promise.all([
    Chapter.aggregate([
      { $match: { projectId: { $in: ids } } },
      { $group: { _id: '$projectId', chapters: { $sum: 1 }, words: { $sum: '$wordCount' }, done: { $sum: { $cond: [{ $eq: ['$status', '定稿'] }, 1, 0] } } } },
    ]),
    Character.aggregate([{ $match: { projectId: { $in: ids } } }, { $group: { _id: '$projectId', n: { $sum: 1 } } }]),
    Foreshadow.aggregate([{ $match: { projectId: { $in: ids }, status: '未回收' } }, { $group: { _id: '$projectId', n: { $sum: 1 } } }]),
    Memory.aggregate([{ $match: { projectId: { $in: ids } } }, { $group: { _id: '$projectId', n: { $sum: 1 } } }]),
  ]);
  const toMap = (arr) => Object.fromEntries(arr.map((a) => [String(a._id), a]));
  const cm = toMap(chapAgg);
  const chm = toMap(charAgg);
  const fm = toMap(fsAgg);
  const mm = toMap(memAgg);

  res.json(
    docs.map((d) => {
      const j = d.toJSON();
      const id = j.id;
      j.stats = {
        chapters: cm[id]?.chapters || 0,
        words: cm[id]?.words || 0,
        doneChapters: cm[id]?.done || 0,
        characters: chm[id]?.n || 0,
        openForeshadow: fm[id]?.n || 0,
        memory: mm[id]?.n || 0,
      };
      return j;
    })
  );
}));

/* ------------------------------ 新建作品 ------------------------------ */
router.post('/', asyncH(async (req, res) => {
  const body = req.body || {};
  const title = str(body.title).trim();
  if (!title) throw new HttpError(400, '书名不能为空');

  const project = await Project.create({
    ...emptyProjectMeta(title),
    volume: str(body.volume),
    era: str(body.era),
    logline: str(body.logline),
    targetWords: Math.max(0, toNum(body.targetWords, 200000)),
    dailyGoal: Math.max(1, toNum(body.dailyGoal, 2000)),
  });
  if (body.withSample) await seedProject(project);
  res.status(201).json(project.toJSON());
}));

/* ------------------------------ 导入 JSON（兼容单文件工作台备份格式） ------------------------------ */
router.post('/import', asyncH(async (req, res) => {
  const body = req.body || {};
  const meta = body.meta;
  if (!meta || typeof meta !== 'object') throw new HttpError(400, '导入文件格式不正确：缺少 meta');

  const project = await Project.create({
    title: str(meta.title).trim() || '导入作品',
    volume: str(meta.volume),
    era: str(meta.era),
    logline: str(meta.logline),
    targetWords: Math.max(0, toNum(meta.targetWords, 200000)),
    dailyGoal: Math.max(1, toNum(meta.dailyGoal, 2000)),
    dailyLog: meta.dailyLog && typeof meta.dailyLog === 'object' ? meta.dailyLog : {},
    isSample: false,
  });
  const pid = project._id;

  // 章节：旧 id -> 新 id 映射，供时间线 / 伏笔引用
  const idMap = new Map();
  const chapters = Array.isArray(body.chapters) ? body.chapters : [];
  if (chapters.length) {
    const docs = chapters.map((c, i) => {
      const _id = new mongoose.Types.ObjectId();
      if (c && c.id) idMap.set(String(c.id), String(_id));
      const content = str(c && c.content);
      return {
        _id,
        projectId: pid,
        title: str(c && c.title).trim() || `第 ${i + 1} 章`,
        status: pickEnum(c && c.status, CHAPTER_STATUS, '草稿'),
        order: toNum(c && c.order, i + 1),
        content,
        outline: str(c && c.outline) || str(c && c.summary),
        summary: str(c && c.summary),
        wordCount: countWords(content),
      };
    });
    await Chapter.insertMany(docs);
  }
  const mapRef = (v) => (v && idMap.has(String(v)) ? idMap.get(String(v)) : '');

  const characters = Array.isArray(body.characters) ? body.characters : [];
  if (characters.length) {
    await Character.insertMany(
      characters.map((c) => ({
        projectId: pid,
        name: str(c.name).trim() || '未命名',
        alias: str(c.alias),
        role: str(c.role),
        camp: str(c.camp),
        status: pickEnum(c.status, CHAR_STATUS, '在场'),
        age: str(c.age),
        appearance: str(c.appearance),
        personality: str(c.personality),
        relations: str(c.relations),
        firstChapter: str(c.firstChapter),
        tags: str(c.tags),
        notes: str(c.notes),
      }))
    );
  }

  const settings = Array.isArray(body.settings) ? body.settings : [];
  if (settings.length) {
    await Setting.insertMany(
      settings.map((s) => ({
        projectId: pid,
        category: pickEnum(s.category, SETTING_CATS, '其他'),
        title: str(s.title).trim() || '未命名设定',
        content: str(s.content),
        tags: str(s.tags),
        source: str(s.source),
      }))
    );
  }

  const timeline = Array.isArray(body.timeline) ? body.timeline : [];
  if (timeline.length) {
    await Timeline.insertMany(
      timeline.map((t) => ({
        projectId: pid,
        date: str(t.date).trim() || '时间待定',
        title: str(t.title).trim() || '未命名事件',
        place: str(t.place),
        characters: str(t.characters),
        chapterId: mapRef(t.chapterId),
        content: str(t.content),
        source: ['史实', '正文', '摘要', '手动'].includes(t.source) ? t.source : '手动',
      }))
    );
  }

  const foreshadow = Array.isArray(body.foreshadow) ? body.foreshadow : [];
  if (foreshadow.length) {
    await Foreshadow.insertMany(
      foreshadow.map((f) => ({
        projectId: pid,
        title: str(f.title).trim() || '未命名伏笔',
        status: pickEnum(f.status, FS_STATUS, '未回收'),
        plantedChapter: mapRef(f.plantedChapter),
        payoffChapter: mapRef(f.payoffChapter),
        content: str(f.content),
        notes: str(f.notes),
      }))
    );
  }

  const library = Array.isArray(body.library) ? body.library : [];
  if (library.length) {
    await LibraryItem.insertMany(
      library.map((l) => ({
        projectId: pid,
        title: str(l.title).trim() || '未命名资料',
        category: pickEnum(l.category, LIB_CATS, '其他'),
        source: str(l.source),
        url: str(l.url),
        tags: str(l.tags),
        excerpt: str(l.excerpt) || '（无摘录）',
        note: str(l.note),
      }))
    );
  }

  const memory = Array.isArray(body.memory) ? body.memory : [];
  if (memory.length) {
    await Memory.insertMany(
      memory.map((m) => ({
        projectId: pid,
        type: pickEnum(m.type, MEM_TYPES, '章节摘要'),
        date: str(m.date) || dateStr(),
        title: str(m.title).trim() || '未命名记忆',
        content: str(m.content) || '（空）',
        tags: str(m.tags),
      }))
    );
  }

  res.status(201).json(project.toJSON());
}));

/* ------------------------------ 写作风格（按作品隔离） ------------------------------ */
router.get('/styles/presets', (req, res) => {
  res.json({
    labels: PRESET_LABELS,
    presets: Object.fromEntries(
      Object.entries(BUILTIN_PRESETS).map(([k, v]) => [k, {
        name: v.name, genre: v.genre, tone: v.tone,
        chapterWords: v.chapterWords, targetWords: v.targetWords,
        coolPoints: v.coolPoints, notes: v.notes,
      }])
    ),
  });
});

router.get('/:pid/style', loadProject, asyncH(async (req, res) => {
  res.json(await getProjectStyle(req.project._id, req.project));
}));

router.patch('/:pid/style', loadProject, asyncH(async (req, res) => {
  const style = await saveProjectStyle(req.project._id, req.body || {});
  clearProjectStyleCache(req.project._id);
  res.json(style);
}));

router.post('/:pid/style/reset', loadProject, asyncH(async (req, res) => {
  const preset = str(req.body && req.body.preset) || 'default';
  if (!BUILTIN_PRESETS[preset]) throw new HttpError(400, '未知风格预设：' + preset);
  const style = await resetProjectStyle(req.project._id, preset);
  clearProjectStyleCache(req.project._id);
  res.json(style);
}));

router.post('/:pid/style/clone', loadProject, asyncH(async (req, res) => {
  const fromPid = str(req.body && req.body.fromPid).trim();
  if (!fromPid) throw new HttpError(400, '缺少来源作品 fromPid');
  if (!mongoose.isValidObjectId(fromPid)) throw new HttpError(400, '来源作品 ID 格式不正确');
  const style = await cloneProjectStyle(fromPid, req.project._id);
  clearProjectStyleCache(req.project._id);
  res.json(style);
}));

/* ------------------------------ 作品详情 / 更新 / 删除 ------------------------------ */
router.get('/:pid', loadProject, asyncH(async (req, res) => {
  res.json(req.project.toJSON());
}));

router.patch('/:pid', loadProject, asyncH(async (req, res) => {
  const p = req.project;
  const body = req.body || {};
  if (body.title !== undefined) {
    const t = str(body.title).trim();
    if (!t) throw new HttpError(400, '书名不能为空');
    p.title = t;
  }
  if (body.volume !== undefined) p.volume = str(body.volume).trim();
  if (body.era !== undefined) p.era = str(body.era).trim();
  if (body.logline !== undefined) p.logline = str(body.logline).trim();
  if (body.targetWords !== undefined) p.targetWords = Math.max(0, toNum(body.targetWords, p.targetWords));
  if (body.dailyGoal !== undefined) p.dailyGoal = Math.max(1, toNum(body.dailyGoal, p.dailyGoal));
  await p.save();
  res.json(p.toJSON());
}));

router.delete('/:pid', loadProject, asyncH(async (req, res) => {
  await clearProjectData(req.project._id);
  await Project.deleteOne({ _id: req.project._id });
  res.json({ ok: true, id: String(req.project._id) });
}));

/* ------------------------------ 重置示例 / 清空 / 总览 ------------------------------ */
router.post('/:pid/reset', loadProject, asyncH(async (req, res) => {
  const project = req.project;
  // 重置为示例时补上示例作品的元信息
  Object.assign(project, defaultSampleMeta());
  project.markModified('dailyLog');
  await seedProject(project);
  res.json(project.toJSON());
}));

router.post('/:pid/clear', loadProject, asyncH(async (req, res) => {
  const project = req.project;
  await clearProjectData(project._id);
  project.dailyLog = {};
  project.isSample = false;
  project.markModified('dailyLog');
  await project.save();
  res.json(project.toJSON());
}));

router.get('/:pid/overview', loadProject, asyncH(async (req, res) => {
  const pid = req.project._id;
  const [chapAgg] = await Chapter.aggregate([
    { $match: { projectId: pid } },
    { $group: { _id: null, chapters: { $sum: 1 }, words: { $sum: '$wordCount' }, done: { $sum: { $cond: [{ $eq: ['$status', '定稿'] }, 1, 0] } } } },
  ]);
  const [characterCount, presentCharacters, foreshadowCount, openForeshadow, memoryCount, libraryCount, settingCount, timelineCount] = await Promise.all([
    Character.countDocuments({ projectId: pid }),
    Character.countDocuments({ projectId: pid, status: '在场' }),
    Foreshadow.countDocuments({ projectId: pid }),
    Foreshadow.countDocuments({ projectId: pid, status: '未回收' }),
    Memory.countDocuments({ projectId: pid }),
    LibraryItem.countDocuments({ projectId: pid }),
    Setting.countDocuments({ projectId: pid }),
    Timeline.countDocuments({ projectId: pid }),
  ]);
  const today = dateStr();
  const log = req.project.dailyLog || {};
  res.json({
    totalWords: chapAgg?.words || 0,
    chapterCount: chapAgg?.chapters || 0,
    doneChapters: chapAgg?.done || 0,
    characterCount,
    presentCharacters,
    foreshadowCount,
    openForeshadow,
    memoryCount,
    libraryCount,
    settingCount,
    timelineCount,
    today,
    todayWords: Number(log[today]) || 0,
    dailyLog: log,
    dailyGoal: req.project.dailyGoal,
    targetWords: req.project.targetWords,
  });
}));

export default router;
