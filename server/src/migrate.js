// 数据迁移 / 云端同步脚本：把「墨海」的全部集合在本地 MongoDB 与线上 Atlas 云库之间全量同步
//
// 快捷用法（读取 server/.env 的 MONGODB_LOCAL_URI / MONGODB_CLOUD_URI）：
//   线上 → 本地（拉取）：  npm run db:pull      （或 node src/migrate.js --pull）
//   线上 → 本地（合并）：  npm run db:merge     （或 node src/migrate.js --merge，按 _id 合并，保留本地独有文档）
//   本地 → 线上（推送）：  npm run db:push      （或 node src/migrate.js --push）
//   比对本地与线上差异：   npm run db:check     （或 node src/migrate.js --check）
//   强制覆盖（跳过保护）： npm run db:push -- --force
//
// 通用用法（自定义连接串）：
//   node src/migrate.js --from "<源URI>" --to "<目标URI>" [--db novel_workbench] [--check] [--force]
//
// 说明：
//   · 目标集合会被「全量覆盖」（先清空再写入，保留原 _id / createdAt / updatedAt），源数据不动
//   · 自动覆盖全部 9 个已知集合（含 chapterrevisions 版本快照）并自动发现其余非系统集合
//   · 远程连接自动沿用 server/.env 里的 SOCKS5 代理（MONGO_PROXY_HOST / MONGO_PROXY_PORT），本地库直连
//   · 内置防误覆盖保护：源库为空、或目标库存在更新的写入时间时会中止并提示（确认无误可加 --force）
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { buildMongoOptions } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const BASE_COLLECTIONS = [
  'projects',
  'chapters',
  'chapterrevisions',
  'characters',
  'settings',
  'timelines',
  'foreshadows',
  'libraryitems',
  'memories',
];

function arg(name, def = '') {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  const pref = process.argv.find((a) => a.startsWith(`--${name}=`));
  return pref ? pref.slice(name.length + 3) : def;
}

const isPull = process.argv.includes('--pull');
const isPush = process.argv.includes('--push');
const isMerge = process.argv.includes('--merge');
const checkOnly = process.argv.includes('--check');
const force = process.argv.includes('--force');
const dbName = arg('db', 'novel_workbench');

if ([isPull, isPush, isMerge].filter(Boolean).length > 1) {
  console.error('不能同时指定 --pull、--push 和 --merge');
  process.exit(1);
}

const defaultLocalUri = process.env.MONGODB_LOCAL_URI || 'mongodb://127.0.0.1:27017/novel_workbench';
const defaultCloudUri = process.env.MONGODB_CLOUD_URI || '';

let fromUri = arg('from', '');
let toUri = arg('to', '');
let modeLabel = 'custom';

if (isPull || isMerge) {
  modeLabel = isMerge ? 'merge' : 'pull';
  fromUri = fromUri || defaultCloudUri;
  toUri = toUri || defaultLocalUri;
} else if (isPush) {
  modeLabel = 'push';
  fromUri = fromUri || defaultLocalUri;
  toUri = toUri || defaultCloudUri;
} else if (checkOnly && !toUri) {
  modeLabel = 'check';
  fromUri = fromUri || defaultLocalUri;
  toUri = defaultCloudUri;
} else {
  fromUri = fromUri || process.env.MONGODB_URI || defaultLocalUri;
}

if (!fromUri || !toUri) {
  console.error('缺少源或目标连接串。');
  console.error('快捷用法（需在 server/.env 配置 MONGODB_LOCAL_URI 和 MONGODB_CLOUD_URI）：');
  console.error('  node src/migrate.js --pull             # 线上 → 本地（全量覆盖）');
  console.error('  node src/migrate.js --merge            # 线上 → 本地（按 _id 合并，保留本地独有）');
  console.error('  node src/migrate.js --push             # 本地 → 线上');
  console.error('  node src/migrate.js --check            # 比对本地与线上');
  console.error('自定义用法：');
  console.error('  node src/migrate.js --from "<源URI>" --to "<目标URI>" [--check] [--force]');
  process.exit(1);
}

if (fromUri === toUri) {
  console.error('源与目标是同一个连接串，无需同步');
  process.exit(1);
}

const mask = (s) => String(s).replace(/:\/\/([^:@/]+):([^@/]+)@/, '://$1:***@');

// URI 里已经写了库名（.../dbname 或 .../dbname?opts）就尊重它；没写才用 --db（默认 novel_workbench）
function dbOptions(uri) {
  const hasDb = /^mongodb(\+srv)?:\/\/[^/]+\/[^?]+/.test(String(uri));
  const base = hasDb ? { serverSelectionTimeoutMS: 12000 } : { dbName, serverSelectionTimeoutMS: 12000 };
  return buildMongoOptions(uri, base);
}

async function connect(uri, tag) {
  const opts = dbOptions(uri);
  const proxyInfo = opts.proxyHost ? `（SOCKS5 ${opts.proxyHost}:${opts.proxyPort}）` : '（直连）';
  const conn = mongoose.createConnection(uri, opts);
  await conn.asPromise();
  console.log(`[${tag}] 已连接：${conn.db.databaseName}${proxyInfo}`);
  return conn;
}

async function discoverCollections(src, dst) {
  const listNames = async (conn) => {
    const cols = await conn.db.listCollections({}, { nameOnly: true }).toArray();
    return cols.map((c) => c.name).filter((n) => !n.startsWith('system.'));
  };
  const [srcNames, dstNames] = await Promise.all([listNames(src), listNames(dst)]);
  const extra = [...new Set([...srcNames, ...dstNames])].filter((n) => !BASE_COLLECTIONS.includes(n)).sort();
  return [...BASE_COLLECTIONS, ...extra];
}

async function getCollectionSummary(conn, names) {
  const stats = {};
  let totalDocs = 0;
  let latestMs = 0;
  for (const name of names) {
    const col = conn.db.collection(name);
    const count = await col.countDocuments();
    totalDocs += count;
    let colLatestMs = 0;
    if (count > 0) {
      const latestDoc = await col
        .find({}, { projection: { updatedAt: 1, createdAt: 1 } })
        .sort({ updatedAt: -1, createdAt: -1 })
        .limit(1)
        .toArray();
      const dt = latestDoc[0]?.updatedAt || latestDoc[0]?.createdAt;
      if (dt) {
        colLatestMs = new Date(dt).getTime();
        if (colLatestMs > latestMs) latestMs = colLatestMs;
      }
    }
    stats[name] = { count, latestMs: colLatestMs };
  }
  return { stats, totalDocs, latestMs };
}

function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function main() {
  const modeTitle =
    modeLabel === 'pull'
      ? '线上 → 本地（--pull）'
      : modeLabel === 'merge'
        ? '线上 → 本地（--merge，按 _id 合并）'
        : modeLabel === 'push'
          ? '本地 → 线上（--push）'
          : modeLabel === 'check'
            ? '本地 vs 线上（--check）'
            : '自定义同步';
  console.log('模式：', modeTitle);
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
    console.error('提示：');
    console.error('  ① 本地库：确认本机 mongod 已启动（mongodb://127.0.0.1:27017）');
    console.error('  ② 线上 Atlas：确认网络/代理（MONGO_PROXY_HOST/PORT）与 IP 白名单正常');
    await src.close().catch(() => {});
    process.exit(1);
  }

  const collections = await discoverCollections(src, dst);
  const [srcInfo, dstInfo] = await Promise.all([
    getCollectionSummary(src, collections),
    getCollectionSummary(dst, collections),
  ]);

  let total = 0;
  let allSame = true;

  if (checkOnly) {
    console.log('\n[数据比对 --check]');
    for (const name of collections) {
      const a = srcInfo.stats[name];
      const b = dstInfo.stats[name];
      let same = a.count === b.count;
      if (same && a.count > 0) {
        const [aIds, bIds] = await Promise.all([
          src.db.collection(name).find({}, { projection: { _id: 1, updatedAt: 1 } }).toArray(),
          dst.db.collection(name).find({}, { projection: { _id: 1, updatedAt: 1 } }).toArray(),
        ]);
        const bMap = new Map(bIds.map((d) => [String(d._id), d.updatedAt ? new Date(d.updatedAt).getTime() : 0]));
        if (aIds.length !== bIds.length) {
          same = false;
        } else {
          for (const d of aIds) {
            const k = String(d._id);
            const t = d.updatedAt ? new Date(d.updatedAt).getTime() : 0;
            if (!bMap.has(k) || bMap.get(k) !== t) {
              same = false;
              break;
            }
          }
        }
      }
      if (!same) allSame = false;
      console.log(
        `  ${same ? '✔' : '✘'} ${name.padEnd(18)} 源 ${String(a.count).padStart(4)} (${fmtTime(a.latestMs)}) | 目标 ${String(b.count).padStart(4)} (${fmtTime(b.latestMs)})`
      );
    }
    console.log(`\n总计：源 ${srcInfo.totalDocs} 条（最新 ${fmtTime(srcInfo.latestMs)}） | 目标 ${dstInfo.totalDocs} 条（最新 ${fmtTime(dstInfo.latestMs)}）`);
    console.log(
      allSame
        ? '两边集合数量、文档 _id 与更新时间完全一致 ✔'
        : `两边存在差异 ✘（仅想同步线上且保留本地独有文档请用 npm run db:merge；需要整库对齐请用 npm run db:push 或 npm run db:pull）`
    );
  } else {
    // 安全保护 1：禁止用空源库覆盖非空目标库（除非 --force）
    const srcProjects = srcInfo.stats.projects?.count || 0;
    const dstProjects = dstInfo.stats.projects?.count || 0;
    if (!force && ((srcInfo.totalDocs === 0 && dstInfo.totalDocs > 0) || (srcProjects === 0 && dstProjects > 0))) {
      console.error('\n[已中止] 防误覆盖保护：源库作品数为 0（总文档 ' + srcInfo.totalDocs + ' 条），而目标库有 ' + dstInfo.totalDocs + ' 条数据！');
      console.error('        如果确实要清空覆盖目标库，请追加 --force 重试。');
      await src.close();
      await dst.close();
      process.exit(2);
    }

    // 安全保护 2：目标库存在比源库更新的写入时间时提醒（除非 --force）
    if (!force && dstInfo.latestMs > srcInfo.latestMs + 1000) {
      console.error('\n[已中止] 防误覆盖保护：目标库存在比源库更新的修改！');
      console.error(`        源库最新修改：${fmtTime(srcInfo.latestMs)}（共 ${srcInfo.totalDocs} 条）`);
      console.error(`        目标最新修改：${fmtTime(dstInfo.latestMs)}（共 ${dstInfo.totalDocs} 条）`);
      console.error('        请先执行 npm run db:check 核对差异；若确认要以源库为准强行覆盖，请追加 --force（例如 npm run db:push -- --force）。');
      await src.close();
      await dst.close();
      process.exit(2);
    }

    if (isMerge) {
      console.log(`\n[开始合并：共 ${collections.length} 个集合，按 _id 以源为准更新/新增，保留目标独有文档]`);
      for (const name of collections) {
        const docs = await src.db.collection(name).find({}).toArray();
        const before = await dst.db.collection(name).countDocuments();
        let inserted = 0;
        let updated = 0;
        if (docs.length) {
          const res = await dst.db.collection(name).bulkWrite(
            docs.map((doc) => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } })),
            { ordered: false }
          );
          inserted = res.upsertedCount;
          updated = res.modifiedCount;
        }
        const after = await dst.db.collection(name).countDocuments();
        const kept = Math.max(0, after - docs.length);
        total += inserted + updated;
        console.log(
          `  ✔ ${name.padEnd(18)} 源 ${String(docs.length).padStart(4)} 条 → 新增 ${inserted}，更新 ${updated}，目标共 ${after} 条${kept ? `（保留目标独有 ${kept} 条）` : ''}`
        );
      }
      console.log(`\n合并完成：共写入 ${total} 条文档到「${dst.db.databaseName}」✔`);
    } else {
      console.log(`\n[开始全量同步：共 ${collections.length} 个集合，目标先清空再写入，源数据不动]`);
      for (const name of collections) {
        const docs = await src.db.collection(name).find({}).toArray();
        await dst.db.collection(name).deleteMany({});
        if (docs.length) await dst.db.collection(name).insertMany(docs, { ordered: false });
        const after = await dst.db.collection(name).countDocuments();
        const ok = after === docs.length;
        if (!ok) allSame = false;
        total += docs.length;
        console.log(`  ${ok ? '✔' : '✘'} ${name.padEnd(18)} ${String(docs.length).padStart(4)} 条 → 目标 ${after} 条`);
      }
      console.log(`\n同步完成：共写入 ${total} 条文档到「${dst.db.databaseName}」${allSame ? ' ✔' : '（有集合数量不符，请检查）'}`);
    }
  }

  await src.close();
  await dst.close();
  process.exit(allSame ? 0 : 1);
}

main().catch((e) => {
  console.error('同步失败：', e.message || e);
  process.exit(1);
});
