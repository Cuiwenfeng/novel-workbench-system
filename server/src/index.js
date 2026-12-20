import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDB } from './db.js';
import { createApp } from './app.js';
import { Project } from './models.js';
import { seedProject, defaultSampleMeta } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const PORT = Number(process.env.PORT || 3001);
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/novel_workbench';

async function main() {
  await connectDB(MONGODB_URI);
  const safeUri = MONGODB_URI.replace(/:\/\/([^:@/]+):([^@/]+)@/, '://$1:***@');
  console.log('[db] 已连接 MongoDB：' + safeUri);

  if (process.env.AUTO_SEED !== 'false') {
    const count = await Project.countDocuments();
    if (count === 0) {
      const p = await Project.create(defaultSampleMeta());
      await seedProject(p);
      console.log('[seed] 首次启动：已写入示例作品《' + p.title + '》');
    }
  }

  const app = createApp();
  app.listen(PORT, () => {
    console.log('[server] 墨海小说工作台已启动： http://127.0.0.1:' + PORT);
  });
}

main().catch((err) => {
  console.error('[fatal] 启动失败：', err.message || err);
  if (err.name === 'MongooseServerSelectionError') {
    console.error('        请确认 MongoDB 已启动（默认 mongodb://127.0.0.1:27017），或在 server/.env 修改 MONGODB_URI。');
  }
  process.exit(1);
});
