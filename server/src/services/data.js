import { Chapter, Character, Setting, Timeline, Foreshadow, LibraryItem, Memory } from '../models.js';
import { getDataRevs } from './cacheRev.js';

/* ================================================================
 * 项目数据分片缓存（2026-12-24）
 * 背景：MongoDB Atlas 走 SOCKS 代理，一次「7 集合全量加载」要 4—6 秒；AI 每次 plan/write/review
 * 都要 loadProjectData，慢且浪费。
 * 做法：拆成两片，各自按版本号缓存——
 *   · chapters 片：章节集合（正文/细纲/摘要/快照）——Chapter 有写入就失效；
 *   · global   片：人物/设定/时间线/伏笔/资料库/记忆——只在“大剧情资料”有写入时失效。
 * 版本号由 models.js 的写入钩子 bump（services/cacheRev.js），所以缓存不会读到旧数据。
 * ================================================================ */
const SLICE = new Map(); // `${pid}|${slice}` → { rev, promise }

function getSlice(pid, slice, rev, loader) {
  const key = `${pid}|${slice}`;
  const hit = SLICE.get(key);
  if (hit && hit.rev === rev) return hit.promise;
  const entry = { rev, promise: Promise.resolve().then(loader) };
  SLICE.set(key, entry);
  entry.promise.catch(() => {
    if (SLICE.get(key) === entry) SLICE.delete(key);
  });
  return entry.promise;
}

async function loadChapters(pid) {
  const rows = await Chapter.find({ projectId: pid }).select('-discussions').sort({ order: 1, createdAt: 1, _id: 1 });
  return rows.map((d) => d.toJSON());
}

async function loadGlobal(pid) {
  const [characters, settings, timeline, foreshadow, library, memory] = await Promise.all([
    Character.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Setting.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Timeline.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Foreshadow.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    LibraryItem.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Memory.find({ projectId: pid }).sort({ date: -1, createdAt: -1, _id: -1 }),
  ]);
  return {
    characters: characters.map((d) => d.toJSON()),
    settings: settings.map((d) => d.toJSON()),
    timeline: timeline.map((d) => d.toJSON()),
    foreshadow: foreshadow.map((d) => d.toJSON()),
    library: library.map((d) => d.toJSON()),
    memory: memory.map((d) => d.toJSON()),
  };
}

// 清空全部数据缓存（测试/手动维护用）
export function clearProjectDataCache() {
  SLICE.clear();
}

// 一次性加载某作品的全部内容（按展示顺序），供上下文包 / 导出 / AI 写作使用
export async function loadProjectData(pid) {
  const revs = getDataRevs();
  const key = String(pid);
  const [chapters, globals] = await Promise.all([
    getSlice(key, 'chapters', revs.chapters, () => loadChapters(pid)),
    getSlice(key, 'global', revs.global, () => loadGlobal(pid)),
  ]);
  // 返回新数组壳，避免调用方就地 sort/push 污染缓存；元素对象为只读共享
  return {
    chapters: chapters.slice(),
    characters: globals.characters.slice(),
    settings: globals.settings.slice(),
    timeline: globals.timeline.slice(),
    foreshadow: globals.foreshadow.slice(),
    library: globals.library.slice(),
    memory: globals.memory.slice(),
  };
}
