import { Chapter, Character, Setting, Timeline, Foreshadow, LibraryItem, Memory } from '../models.js';

// 一次性加载某作品的全部内容（按展示顺序），供上下文包 / 导出使用
export async function loadProjectData(pid) {
  const [chapters, characters, settings, timeline, foreshadow, library, memory] = await Promise.all([
    Chapter.find({ projectId: pid }).select('-discussions').sort({ order: 1, createdAt: 1, _id: 1 }),
    Character.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Setting.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Timeline.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Foreshadow.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    LibraryItem.find({ projectId: pid }).sort({ createdAt: 1, _id: 1 }),
    Memory.find({ projectId: pid }).sort({ date: -1, createdAt: -1, _id: -1 }),
  ]);
  return {
    chapters: chapters.map((d) => d.toJSON()),
    characters: characters.map((d) => d.toJSON()),
    settings: settings.map((d) => d.toJSON()),
    timeline: timeline.map((d) => d.toJSON()),
    foreshadow: foreshadow.map((d) => d.toJSON()),
    library: library.map((d) => d.toJSON()),
    memory: memory.map((d) => d.toJSON()),
  };
}
