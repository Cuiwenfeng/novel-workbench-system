// 清空并重建《穿成黄巢：开局我给全军发工资》的资料库（仅此作品，不动其他作品）
// 用法：node src/import-huangchao-library-cli.js
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from './db.js';
import { Project, LibraryItem } from './models.js';
import { buildHuangchaoLibrary, LIB_CATS } from './data/huangchao-library.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/novel_workbench';
const TITLE = '穿成黄巢：开局我给全军发工资';

async function main() {
  await connectDB(MONGODB_URI);
  const project = await Project.findOne({ title: TITLE });
  if (!project) throw new Error(`未找到作品《${TITLE}》，请先运行 import-huangchao-cli.js`);
  const pid = project._id;

  const removed = await LibraryItem.deleteMany({ projectId: pid });
  const items = buildHuangchaoLibrary(pid);
  for (const cat of LIB_CATS) {
    if (!items.some((x) => x.category === cat)) throw new Error(`分类未覆盖：${cat}`);
  }
  await LibraryItem.insertMany(items);

  const byCat = {};
  for (const it of items) byCat[it.category] = (byCat[it.category] || 0) + 1;
  console.log(`[library] 《${TITLE}》资料库已清空并重建：删 ${removed.deletedCount} 条，补 ${items.length} 条`);
  console.log('[library] 分类分布：', byCat);
  await disconnectDB();
}

main().catch(async (err) => {
  console.error('[library] 失败：', err.message || err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
