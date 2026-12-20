// 数据迁移 / 云端同步脚本：把「墨海」的 8 个集合从源 MongoDB 全量复制到目标 MongoDB
//
// 用法（在 server 目录下）：
//   本地 → 云端（Atlas）：   node src/migrate.js --to "mongodb+srv://user:pass@cluster.mongodb.net/novel_workbench?retryWrites=true&w=majority"
//   云端 → 本地（回灌）：    node src/migrate.js --from "mongodb+srv://..." --to "mongodb://127.0.0.1:27017/novel_workbench"
//   只比对两边数量：         node src/migrate.js --to "mongodb+srv://..." --check
//   指定库名（默认 novel_workbench）：--db novel_workbench
//
// 说明：
//   · 目标集合会被「全量覆盖」（先清空再写入，保留原 _id / createdAt / updatedAt），源数据不动
//   · 只给 --to 时，--from 默认取 server/.env 里的 MONGODB_URI（即本机库）
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const COLLECTIONS = ['projects', 'chapters', 'characters', 'settings', 'timelines', 'foreshadows', 'libraryitems', 'memories'];

function arg(name, def = '') {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  const pref = process.argv.find((a) => a.startsWith(`--${name}=`));
  return pref ? pref.slice(name.length + 3) : def;
}

const fromUri = arg('from', process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/novel_workbench');
const toUri = arg('to', '');
const dbName = arg('db', 'novel_workbench');
const checkOnly = process.argv.includes('--check');

if (!toUri) {
  console.error('用法: node src/migrate.js --to "<目标连接串>" [--from "<源连接串>"] [--db novel_workbench] [--check]');
  console.error('示例: node src/migrate.js --to "mongodb+srv://user:pass@cluster0.xxxxx.mongodb.net/novel_workbench?retryWrites=true&w=majority"');
  process.exit(1);
}
if (fromUri === toUri) {
  console.error('源与目标是同一个连接串，无需迁移');
  process.exit(1);
}

const mask = (s) => String(s).replace(/:\/\/([^:@/]+):([^@/]+)@/, '://$1:***@');

// URI 里已经写了库名（.../dbname 或 .../dbname?opts）就尊重它；没写才用 --db（默认 novel_workbench）
function dbOptions(uri) {
  const hasDb = /^mongodb(\+srv)?:\/\/[^/]+\/[^?]+/.test(String(uri));
  return hasDb ? { serverSelectionTimeoutMS: 12000 } : { dbName, serverSelectionTimeoutMS: 12000 };
}

async function connect(uri, tag) {
  const conn = mongoose.createConnection(uri, dbOptions(uri));
  await conn.asPromise();
  console.log(`[${tag}] 已连接：${conn.db.databaseName}`);
  return conn;
}

async function main() {
  console.log('源  ：', mask(fromUri));
  console.log('目标：', mask(toUri));
  let src;
  let dst;
  try {
    src = await connect(fromUri, 'from');
  } catch (e) {
    console.error('连接源数据库失败：' + e.message);
    process.exit(1);
  }
  try {
    dst = await connect(toUri, 'to');
  } catch (e) {
    console.error('连接目标数据库失败：' + e.message);
    console.error('提示（MongoDB Atlas）：');
    console.error('  ① Database Access 里建数据库用户，确认用户名密码（密码里的 @ : / ? # 等特殊字符要 URL 编码）');
    console.error('  ② Network Access 里放行当前出口 IP（或 0.0.0.0/0 方便但请用强密码）');
    console.error('  ③ 连接串形如 mongodb+srv://用户:密码@集群.xxxxx.mongodb.net/novel_workbench?retryWrites=true&w=majority');
    await src.close().catch(() => {});
    process.exit(1);
  }

  let total = 0;
  let allSame = true;

  if (checkOnly) {
    console.log('\n[数量比对 --check]');
    for (const name of COLLECTIONS) {
      const a = await src.db.collection(name).countDocuments();
      const b = await dst.db.collection(name).countDocuments();
      const same = a === b;
      if (!same) allSame = false;
      console.log(`  ${same ? '✔' : '✘'} ${name.padEnd(13)} 源 ${String(a).padStart(4)} | 目标 ${String(b).padStart(4)}`);
    }
    console.log(allSame ? '\n两边数量一致 ✔' : '\n两边数量不一致 ✘（去掉 --check 再跑一次可全量覆盖迁移）');
  } else {
    console.log('\n[开始全量迁移：目标集合先清空再写入，源数据不动]');
    for (const name of COLLECTIONS) {
      const docs = await src.db.collection(name).find({}).toArray();
      await dst.db.collection(name).deleteMany({});
      if (docs.length) await dst.db.collection(name).insertMany(docs, { ordered: false });
      const after = await dst.db.collection(name).countDocuments();
      const ok = after === docs.length;
      if (!ok) allSame = false;
      total += docs.length;
      console.log(`  ${ok ? '✔' : '✘'} ${name.padEnd(13)} ${String(docs.length).padStart(4)} 条 → 目标 ${after} 条`);
    }
    console.log(`\n迁移完成：共写入 ${total} 条文档到「${dst.db.databaseName}」${allSame ? ' ✔' : '（有集合数量不符，请检查）'}`);
    console.log('下一步：把 server/.env 的 MONGODB_URI 改成目标连接串并重启服务（npm start），办公室与家里即可共用同一份数据。');
  }

  await src.close();
  await dst.close();
  process.exit(allSame ? 0 : 1);
}

main().catch((e) => {
  console.error('迁移失败：', e.message || e);
  process.exit(1);
});
