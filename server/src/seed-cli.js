// 手动初始化 / 重置示例作品
// 用法：
//   npm run seed            → 若不存在示例作品则创建，存在则重置其内容为示例
//   npm run seed -- --reset → 先清空整个数据库的作品数据，再写入示例作品
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from './db.js';
import { Project, CHILD_MODELS } from './models.js';
import { seedProject, defaultSampleMeta } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/novel_workbench';
const reset = process.argv.includes('--reset');

async function main() {
  await connectDB(MONGODB_URI);
  if (reset) {
    await Promise.all(CHILD_MODELS.map((M) => M.deleteMany({})));
    await Project.deleteMany({});
    console.log('[seed] 已清空全部作品数据');
  }
  let p = await Project.findOne({ isSample: true });
  if (!p) {
    p = await Project.create(defaultSampleMeta());
  }
  await seedProject(p);
  console.log(`[seed] 示例作品已就绪：《${p.title}》 id=${String(p._id)}`);
  await disconnectDB();
}

main().catch(async (err) => {
  console.error('[seed] 失败：', err.message || err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
