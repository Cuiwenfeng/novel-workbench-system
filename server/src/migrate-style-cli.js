// 为库内所有作品按书名匹配内置风格模板并落库（幂等，不覆盖已编辑风格）
// 用法：node src/migrate-style-cli.js [--force]
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from './db.js';
import { Project, ProjectStyle } from './models.js';
import { getProjectStyle, buildSystemBase, presetForTitle, BUILTIN_PRESETS } from './services/styleGuide.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/novel_workbench';
const force = process.argv.includes('--force');

async function main() {
  await connectDB(MONGODB_URI);
  const projects = await Project.find().sort({ createdAt: 1 });
  for (const p of projects) {
    const existed = await ProjectStyle.findOne({ projectId: p._id });
    if (existed && !force) {
      console.log(`[style] 跳过（已配置）：《${p.title}》 → ${existed.preset} / ${existed.name}`);
      continue;
    }
    const preset = presetForTitle(p.title);
    if (existed && force) {
      await ProjectStyle.deleteOne({ _id: existed._id });
    }
    const s = await getProjectStyle(p._id, p);
    console.log(`[style] ${existed ? '重置' : '初始化'}：《${p.title}》 → ${s.preset} / ${s.name}`);
  }

  // 隔离断言：两本书的 systemBase 不得夹带对方专属规则
  const byPreset = {};
  for (const p of projects) {
    const s = await getProjectStyle(p._id, p);
    const sys = buildSystemBase(p, s);
    byPreset[s.preset] = sys;
    console.log(`[style] 校验《${p.title}》：${sys.length} 字，最低 ${s.chapterWords} 字/章，爽点 ${s.coolPoints.length} 项，称呼 ${s.addressRules.length} 条，禁区 ${s.eraRules.length} 条`);
  }
  const dm = byPreset.daming;
  const hc = byPreset.huangchao;
  if (dm && hc) {
    if (!dm.includes('崔源') || dm.includes('大将军') || dm.includes('舂磨寨')) throw new Error('《大明》风格隔离校验失败');
    if (!hc.includes('大将军') || hc.includes('崔源') || hc.includes('不写“造反”')) throw new Error('《黄巢》风格隔离校验失败');
    console.log('[style] 两本书风格隔离断言通过');
  }
  console.log('[style] 内置预设：', Object.keys(BUILTIN_PRESETS).join(', '));
  await disconnectDB();
}

main().catch(async (err) => {
  console.error('[style] 失败：', err.message || err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
