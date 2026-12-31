// 全书巡检 CLI（零 AI Token）：跨章复述 / 习惯性模板词 / 超长句 / 相对时间短语 / 年代忌讳 / 元数据完整性
// 用法：npm run lint:book                    → 巡检全部作品
//       npm run lint:book -- --project 黄巢  → 按书名关键词或 _id 巡检测试某一部
//       npm run lint:book -- --project 黄巢 --json
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { buildMongoOptions } from './db.js';
import { Project, Chapter } from './models.js';
import { getProjectStyle } from './services/styleGuide.js';
import { runDeterministicLint } from './services/qualityGate.js';
import { runBookLint } from './services/bookLint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

function arg(name, def = '') {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  const pref = process.argv.find((a) => a.startsWith(`--${name}=`));
  return pref ? pref.slice(name.length + 3) : def;
}

const uri = arg('uri', process.env.MONGODB_LOCAL_URI || 'mongodb://127.0.0.1:27017/novel_workbench');
const want = arg('project', '');
const asJson = process.argv.includes('--json');

async function inspectProject(p) {
  const chapters = await Chapter.find({ projectId: p._id }).sort({ order: 1, _id: 1 }).lean();
  const style = await getProjectStyle(p._id, p);
  const plain = chapters.map((c, i) => ({
    id: String(c._id),
    order: Number.isFinite(c.order) ? c.order : i + 1,
    title: c.title || '',
    status: c.status || '',
    content: c.content || '',
    outline: c.outline || '',
    summary: c.summary || '',
    stateSnapshot: c.stateSnapshot || null,
  }));
  const book = runBookLint({ project: { title: p.title || '' }, chapters: plain, style });
  const lintByChapter = plain.map((c, i) => {
    const prevTexts = plain.slice(Math.max(0, i - 3), i).map((x) => ({ order: x.order, title: x.title, content: x.content }));
    const lint = runDeterministicLint(c.content, { era: p.era, style, prevTexts });
    return {
      order: c.order,
      title: c.title,
      status: c.status,
      wordCount: lint.wordCount,
      high: lint.highCount,
      med: lint.medCount,
      hits: lint.hits.filter((h) => h.severity === 'high' || h.severity === 'med').map((h) => `[${h.severity}/${h.type}] ${h.msg}`),
    };
  });
  return { project: { id: String(p._id), title: p.title, era: p.era || '' }, styleName: style.name, book, lintByChapter };
}

function printReport(rep) {
  const { project, book, lintByChapter } = rep;
  const s = book.summary;
  console.log('\n============================================================');
  console.log(`《${project.title}》  ${project.era || ''}`);
  console.log(`共 ${s.chapters} 章 / ${s.totalWords} 字（均 ${s.avgWords} 字/章）`);
  console.log('============================================================');

  console.log('\n【1. 跨章复述（连续≥18字照抄前文）】');
  if (!book.crossRepeats.length) console.log('  ✔ 未发现');
  for (const r of book.crossRepeats) {
    console.log(`  ✘ 第${r.first.order}章 → 第${r.later.order}章（${r.length}字）：${r.text.slice(0, 46)}…`);
  }

  console.log('\n【2. 习惯性模板词（全书词频）】');
  const topTics = (book.tics || []).slice(0, 12);
  if (!topTics.length) console.log('  ✔ 无');
  for (const t of topTics) {
    console.log(`  · 「${t.word}」×${t.count}（每万字 ${t.per10k} 次；单章最高第${t.worst?.order}章 ${t.worst?.count} 次）`);
  }

  console.log('\n【3. 超长句（≥75字无句号，手机端阅读累）】');
  console.log(`  全书 ${s.longSentenceCount} 处，最长 ${s.longSentenceLongest} 字；重灾章：`);
  for (const c of book.longByChapter.slice(0, 6)) {
    console.log(`  · 第${c.order}章 ${c.title.slice(0, 18)}：${c.count} 处（最长 ${c.longest} 字）`);
  }

  console.log('\n【4. 相对/累计时间短语（须对照故事日期与事件章核对）】');
  for (const r of book.relativeTimes.slice(0, 16)) {
    console.log(`  · 第${r.order}章：${r.phrases.join('、')}`);
  }
  if (!book.relativeTimes.length) console.log('  ✔ 无');

  console.log('\n【5. 元数据完整性】');
  console.log(`  定稿 ${book.meta.finalCount} / 草稿 ${book.meta.draftCount}`);
  console.log(`  outline 为空：${book.meta.missingOutline.length ? book.meta.missingOutline.join(',') : '无'}`);
  console.log(`  summary 为空：${book.meta.missingSummary.length ? book.meta.missingSummary.join(',') : '无'}`);
  console.log(`  缺 stateSnapshot：${book.meta.missingSnapshot.length ? book.meta.missingSnapshot.join(',') : '无'}`);

  console.log('\n【6. 逐章 lint（high/med 级）】');
  const flagged = lintByChapter.filter((x) => x.high > 0 || x.med > 0);
  if (!flagged.length) console.log('  ✔ 无 high/med');
  for (const c of flagged) {
    console.log(`  · 第${c.order}章 ${c.title.slice(0, 20)} [high ${c.high} / med ${c.med}]`);
    for (const h of c.hits.slice(0, 4)) console.log(`      - ${h.slice(0, 150)}`);
  }
}

const run = async () => {
  await mongoose.connect(uri, buildMongoOptions(uri, { serverSelectionTimeoutMS: 12000 }));
  let projects;
  if (want) {
    if (/^[0-9a-fA-F]{24}$/.test(want)) projects = await Project.find({ _id: want }).lean();
    else if (/^[0-9a-fA-F]{6,23}$/.test(want)) {
      // 允许只写 _id 前缀（如 6b335d97）
      const all = await Project.find({}).lean();
      projects = all.filter((p) => String(p._id).toLowerCase().startsWith(want.toLowerCase()));
    } else projects = await Project.find({ title: new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).lean();
  } else {
    projects = await Project.find({}).sort({ createdAt: 1 }).lean();
  }
  if (!projects.length) {
    console.error('没有找到匹配的作品：' + (want || '(全部)'));
    await mongoose.disconnect();
    process.exit(1);
  }
  const reports = [];
  for (const p of projects) reports.push(await inspectProject(p));
  if (asJson) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const rep of reports) printReport(rep);
    console.log('\n巡检完成（仅报告，不改动任何数据）。');
  }
  await mongoose.disconnect();
};

run().catch((e) => {
  console.error('巡检失败：', e && e.message ? e.message : e);
  process.exit(1);
});
