// 数据版本总线（2026-12-24）
// models.js 的写入钩子调用 bumpDataRev(kind)；data.js（项目数据分片缓存）与
// chapterPack.js（跨章全局资料块缓存）据此即时失效，保证「写完立刻读到新数据」。
//
// kind:
//   'chapters' → 章节集合（正文/细纲/摘要/快照/状态）有写入：只让「章节片」与单章写作包缓存失效；
//                跨章全局资料块（每 N 章重建一次的那部分）不动。
//   'global'   → 作品/人物/设定/时间线/伏笔/资料库/记忆有写入（即“大剧情资料”更新）：
//                让全局资料片 + 全局资料块缓存 + 单章写作包缓存全部失效。
const revs = { chapters: 0, global: 0, at: 0 };
const listeners = new Set();

export function bumpDataRev(kind = 'global') {
  const k = kind === 'chapters' ? 'chapters' : 'global';
  revs[k] += 1;
  revs.at = Date.now();
  for (const fn of listeners) {
    try {
      fn(k);
    } catch {
      /* 失效回调异常不影响业务写入 */
    }
  }
}

export function getDataRevs() {
  return { chapters: revs.chapters, global: revs.global, at: revs.at };
}

export function onDataRev(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
