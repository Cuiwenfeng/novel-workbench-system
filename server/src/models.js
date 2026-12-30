import mongoose from 'mongoose';
import { bumpDataRev } from './services/cacheRev.js';

const { Schema } = mongoose;

// 统一把 _id 转成 id 输出，隐藏内部字段
function jsonTransform(doc, ret) {
  ret.id = String(ret._id);
  delete ret._id;
  delete ret.__v;
  if (ret.projectId) ret.projectId = String(ret.projectId);
  return ret;
}

const baseOpts = {
  timestamps: true,
  versionKey: false,
  toJSON: { transform: jsonTransform },
  toObject: { transform: jsonTransform },
};

/* ------------------------------ 作品 ------------------------------ */
const projectSchema = new Schema(
  {
    title: { type: String, required: [true, '书名不能为空'], trim: true, default: '未命名作品' },
    volume: { type: String, default: '' },
    era: { type: String, default: '' },
    logline: { type: String, default: '' },
    targetWords: { type: Number, default: 200000, min: 0 },
    dailyGoal: { type: Number, default: 2000, min: 1 },
    // { 'YYYY-MM-DD': 字数 } 每日码字记录（服务端按章节字数差值累计）
    dailyLog: { type: Schema.Types.Mixed, default: () => ({}) },
    isSample: { type: Boolean, default: false },
  },
  baseOpts
);

/* ------------------------------ 章节 ------------------------------ */
const discussionPatchSchema = new Schema(
  {
    find: { type: String, default: '' },
    replace: { type: String, default: '' },
    reason: { type: String, default: '' },
    applied: { type: Boolean, default: false },
  },
  { _id: false }
);

const discussionMsgSchema = new Schema(
  {
    role: { type: String, enum: ['user', 'assistant'], required: true },
    content: { type: String, default: '' },
    selection: { type: String, default: '' },
    // 提问意图模式：'' | 'auto' | 'chat' | 'edit'
    intent: { type: String, default: '' },
    // AI 建议的修改类型：'' | 'patches' | 'replace_all' | 'replace_selection' | 'append' | 'summary'
    editMode: { type: String, default: '' },
    editText: { type: String, default: '' },
    patches: { type: [discussionPatchSchema], default: () => [] },
    // 改前/改后零延迟体检对比快照
    diagnostics: { type: Schema.Types.Mixed, default: null },
    applied: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  },
  {
    toJSON: {
      transform(doc, ret) {
        ret.id = String(ret._id);
        delete ret._id;
        return ret;
      },
    },
    toObject: {
      transform(doc, ret) {
        ret.id = String(ret._id);
        delete ret._id;
        return ret;
      },
    },
  }
);

const chapterSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    title: { type: String, required: [true, '章节标题不能为空'], trim: true },
    status: { type: String, enum: ['大纲', '草稿', '修订', '定稿'], default: '草稿' },
    order: { type: Number, default: 0 },
    content: { type: String, default: '' },
    // 写前细纲（本章必须演完的事件/目标/钩子，驱动 AI 写作与上下文联想）
    outline: { type: String, default: '' },
    // 写后摘要（实际写成的剧情与局面变化，供记忆/审计/导出/时间线使用）
    summary: { type: String, default: '' },
    wordCount: { type: Number, default: 0 },
    writingPlan: { type: String, default: '' },
    writingPlanHash: { type: String, default: '' },
    // 结构化事实快照（JSON Fact Sheet）：时间/地点/银钱/债务/物品/各角色状态与已知信息，供下一章精准承接
    stateSnapshot: { type: Schema.Types.Mixed, default: null },
    stateSnapshotHash: { type: String, default: '' },
    discussions: { type: [discussionMsgSchema], default: () => [] },
  },
  baseOpts
);

/* ------------------------------ 人物 ------------------------------ */
const characterSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    name: { type: String, required: [true, '人物姓名不能为空'], trim: true },
    alias: { type: String, default: '' },
    role: { type: String, default: '' },
    camp: { type: String, default: '' },
    status: { type: String, enum: ['在场', '离场', '死亡'], default: '在场' },
    age: { type: String, default: '' },
    appearance: { type: String, default: '' },
    personality: { type: String, default: '' },
    relations: { type: String, default: '' },
    firstChapter: { type: String, default: '' },
    tags: { type: String, default: '' },
    notes: { type: String, default: '' },
  },
  baseOpts
);

/* ------------------------------ 世界观设定 ------------------------------ */
const settingSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    category: { type: String, enum: ['地理', '金融', '海商', '朝廷', '风俗', '器物', '其他'], default: '地理' },
    title: { type: String, required: [true, '设定标题不能为空'], trim: true },
    content: { type: String, required: [true, '设定内容不能为空'], default: '' },
    tags: { type: String, default: '' },
    source: { type: String, default: '' },
  },
  baseOpts
);

/* ------------------------------ 时间线 ------------------------------ */
const timelineSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    date: { type: String, required: [true, '事件时间不能为空'], trim: true },
    title: { type: String, required: [true, '事件标题不能为空'], trim: true },
    place: { type: String, default: '' },
    characters: { type: String, default: '' },
    chapterId: { type: String, default: '' },
    content: { type: String, default: '' },
    // 来源：史实（总纲年表）/ 正文（AI 从正文提取）/ 摘要（AI 从章节摘要提取）/ 手动
    source: { type: String, enum: ['史实', '正文', '摘要', '手动'], default: '手动' },
    // 同步指纹：正文/摘要内容 hash，用来判断章节是否变化、避免重复调用 AI
    sourceHash: { type: String, default: '' },
  },
  baseOpts
);

/* ------------------------------ 伏笔 ------------------------------ */
const foreshadowSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    title: { type: String, required: [true, '伏笔名称不能为空'], trim: true },
    status: { type: String, enum: ['未回收', '已回收', '弃用'], default: '未回收' },
    plantedChapter: { type: String, default: '' },
    payoffChapter: { type: String, default: '' },
    plantedLabel: { type: String, default: '' },
    payoffLabel: { type: String, default: '' },
    content: { type: String, default: '' },
    notes: { type: String, default: '' },
  },
  baseOpts
);

/* ------------------------------ 资料库 ------------------------------ */
const libraryItemSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    title: { type: String, required: [true, '资料标题不能为空'], trim: true },
    category: {
      type: String,
      enum: ['大纲', '设定', '素材', '史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '其他'],
      default: '其他',
    },
    source: { type: String, default: '' },
    url: { type: String, default: '' },
    tags: { type: String, default: '' },
    excerpt: { type: String, required: [true, '内容摘录不能为空'], default: '' },
    note: { type: String, default: '' },
  },
  baseOpts
);

/* ------------------------------ 记忆库 ------------------------------ */
const memorySchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    type: { type: String, enum: ['章节摘要', '世界状态', '角色状态', '剧情决策', '写作约定'], default: '章节摘要' },
    date: { type: String, default: '' },
    title: { type: String, required: [true, '记忆标题不能为空'], trim: true },
    content: { type: String, required: [true, '记忆内容不能为空'], default: '' },
    tags: { type: String, default: '' },
  },
  baseOpts
);

/* ------------------------------ 作品写作风格（按作品隔离） ------------------------------ */
const projectStyleSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, unique: true, index: true },
    name: { type: String, default: '通用历史小说风格' },
    genre: { type: String, default: '' },
    preset: { type: String, default: 'custom' },
    tone: { type: String, default: '' },
    // 各规则块标题（允许每本书自定义，缺省用通用标题）
    titles: { type: Schema.Types.Mixed, default: () => ({}) },
    // 每章目标/最低字数（驱动 /ai/plan 与审稿门禁）
    chapterWords: { type: Number, default: 3000, min: 500 },
    targetWords: { type: Number, default: 3400, min: 500 },
    // 文风灵魂（骨 / 爽 / 魂 / 肉 / 主角定位）
    styleDna: { type: [String], default: () => [] },
    // ❌ AI腔死水 vs ✅ 活人好戏 示例
    demos: { type: [String], default: () => [] },
    // 爽点清单（供 /ai/plan 与写作提示轮换）
    coolPoints: { type: [String], default: () => [] },
    // 番茄网文爆款写法规范（首页见山 / 黄金三章 / 章末留钩 / 金手指参与剧情 / 情绪曲线等）
    craftRules: { type: [String], default: () => [] },
    // 事实与逻辑红线
    rules: { type: [String], default: () => [] },
    // 称呼铁律
    addressRules: { type: [String], default: () => [] },
    // 史实 / 地理 / 气候 / 器物 / 时代合规硬禁区
    eraRules: { type: [String], default: () => [] },
    // AI 腔死穴（留空则使用全局通用六条）
    aiFlavorRules: { type: [String], default: () => [] },
    // 按作品追加的禁用词
    banWords: { type: [String], default: () => [] },
    // 按作品年代禁忌词（{ token, maxYear, when, severity, msg }）
    anachronismWatch: { type: [Schema.Types.Mixed], default: () => [] },
    // 审稿 / 修稿附加条款
    reviewRules: { type: [String], default: () => [] },
    repairRules: { type: [String], default: () => [] },
    notes: { type: String, default: '' },
  },
  baseOpts
);

const chapterRevisionSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    chapterId: { type: String, required: true, index: true },
    label: { type: String, default: '手动快照' },
    title: { type: String, default: '' },
    content: { type: String, default: '' },
    outline: { type: String, default: '' },
    summary: { type: String, default: '' },
    wordCount: { type: Number, default: 0 },
  },
  baseOpts
);

/* ================================================================
 * 写入钩子 → 数据缓存失效（2026-12-24，配合 services/cacheRev.js + services/data.js）
 * 仅改写作思路等“不进写作包”的字段时，调用方可设 doc.$locals.skipDataRev = true 跳过（省去一次全量重载）。
 * ================================================================ */
function watchWrites(schema, kind) {
  const bumpSave = (doc, next) => {
    try {
      if (!(doc && doc.$locals && doc.$locals.skipDataRev)) bumpDataRev(kind);
    } catch {
      /* ignore */
    }
    if (typeof next === 'function') next();
  };
  const bumpQuery = (res, next) => {
    try {
      bumpDataRev(kind);
    } catch {
      /* ignore */
    }
    if (typeof next === 'function') next();
  };
  schema.post('save', bumpSave);
  schema.post('insertMany', bumpQuery);
  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndRemove']) {
    schema.post(op, bumpQuery);
  }
}

watchWrites(projectSchema, 'global');
watchWrites(projectStyleSchema, 'global');
watchWrites(chapterSchema, 'chapters');
watchWrites(characterSchema, 'global');
watchWrites(settingSchema, 'global');
watchWrites(timelineSchema, 'global');
watchWrites(foreshadowSchema, 'global');
watchWrites(libraryItemSchema, 'global');
watchWrites(memorySchema, 'global');

export const Project = mongoose.model('Project', projectSchema);
export const ProjectStyle = mongoose.model('ProjectStyle', projectStyleSchema);
export const Chapter = mongoose.model('Chapter', chapterSchema);
export const ChapterRevision = mongoose.model('ChapterRevision', chapterRevisionSchema);
export const Character = mongoose.model('Character', characterSchema);
export const Setting = mongoose.model('Setting', settingSchema);
export const Timeline = mongoose.model('Timeline', timelineSchema);
export const Foreshadow = mongoose.model('Foreshadow', foreshadowSchema);
export const LibraryItem = mongoose.model('LibraryItem', libraryItemSchema);
export const Memory = mongoose.model('Memory', memorySchema);

export const MODELS = {
  Project,
  ProjectStyle,
  Chapter,
  ChapterRevision,
  Character,
  Setting,
  Timeline,
  Foreshadow,
  LibraryItem,
  Memory,
};

// 删除作品时需要清理的全部子集合
export const CHILD_MODELS = [ProjectStyle, Chapter, ChapterRevision, Character, Setting, Timeline, Foreshadow, LibraryItem, Memory];
