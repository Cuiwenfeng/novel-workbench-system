// 全书正文同步 CLI（回填/重同步辅助资料）：
//   node src/sync-chapters-cli.js [--from=1] [--to=200] [--pid=<项目id>] [--force]
// 按章节顺序逐章执行与 /ai/chapter-sync 相同的逻辑：
//   摘要 summary / 人物库（新增+状态变化）/ 时间线（正文提取，带时间锚点）/ 本章事实快照 stateSnapshot
// 与路由版本的区别：批量回填默认不写入「自动同步」记忆（避免塞满记忆库）；支持断点续跑（进度记在 /tmp）。
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { Project, Chapter, Character, Timeline } from './models.js';
import { chat } from './services/ai.js';
import { clipHeadTail, extractStateSnapshot } from './services/qualityGate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const arg = (name, def = '') => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

let PROGRESS_FILE = '/tmp/novel_sync_progress.json';
let LOG_FILE = '/tmp/novel_sync_progress.log';

const sha1Short = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
function parseJsonLoose(raw) {
  const t = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch (e) { /* fallthrough */ }
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (e) { /* ignore */ } }
  return null;
}

/* 与 routes/ai.js 的 buildTimeAnchor 保持一致（支持跨朝代年号与公元纪年） */
const ERA_YEAR_RE =
  /(?:(?:武德|贞观|永徽|开元|天宝|至德|乾元|建中|元和|大和|开成|会昌|大中|咸通|乾符|广明|中和|光启|文德|龙纪|大顺|景福|乾宁|光化|天复|天祐|建隆|太平兴国|景祐|庆历|嘉祐|熙宁|元丰|元祐|绍圣|政和|宣和|靖康|建炎|绍兴|乾道|淳熙|嘉定|景定|祥兴|至元|至正|洪武|建文|永乐|宣德|正统|景泰|天顺|成化|弘治|正德|嘉靖|隆庆|万历|泰昌|天启|崇祯|弘光|隆武|永历|顺治|康熙|雍正|乾隆|嘉庆|道光)\s*[元一二三四五六七八九十\d]+\s*年(?:\s*[（(]\s*\d{3,4}\s*[）)])?|公元\s*\d{3,4}\s*年)/;
function pickEraYear(text) {
  const m = String(text || '').match(ERA_YEAR_RE);
  return m ? m[0].replace(/\s+/g, '') : '';
}
function buildTimeAnchor(project, chapters, idx, timeline = []) {
  const ch = chapters[idx] || {};
  const selfYear = pickEraYear(String(ch.outline || ''));
  let prevTime = '';
  const prevCh = idx > 0 ? chapters[idx - 1] : null;
  if (prevCh) {
    if (prevCh.stateSnapshot && prevCh.stateSnapshot.time) prevTime = String(prevCh.stateSnapshot.time).trim();
    if (!prevTime) {
      const pt = (timeline || []).filter((t) => String(t.chapterId || '') === String(prevCh.id) && ['正文', '摘要'].includes(t.source));
      const dated = pt.map((t) => String(t.date || '').trim()).filter((d) => d && !/章节内|据摘要/.test(d));
      if (dated.length) prevTime = dated[dated.length - 1];
    }
  }
  let prevYear = '';
  for (let i = idx - 1; i >= Math.max(0, idx - 15); i--) {
    const c = chapters[i];
    const y = pickEraYear(String(c.outline || '') + '\n' + String(c.summary || '') + '\n' + String((c.stateSnapshot && c.stateSnapshot.time) || ''));
    if (y) { prevYear = `${y}（${c.title || '第' + (i + 1) + '章'}）`; break; }
  }
  const bits = [];
  if (selfYear) bits.push(`本章细纲/摘要提到：${selfYear}`);
  if (prevTime) bits.push(`上一章结束时间：${prevTime}`);
  if (prevYear) bits.push(`最近前文明确年份：${prevYear}`);
  if (!bits.length) {
    const start = String((project && project.era) || '').split(/[—–]/)[0].trim();
    if (start) bits.push(`全书开篇时间：${start}`);
  }
  return bits.join('；');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(line) {
  const s = `${new Date().toISOString().slice(11, 19)} ${line}`;
  fs.appendFileSync(LOG_FILE, s + '\n');
  console.log(s);
}
function loadProgress() {
  try { return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8')); } catch (e) { return { done: [], failed: {}, stats: {} }; }
}
function saveProgress(p) {
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(p, null, 1));
}

async function main() {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/novel_workbench';
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const allProjects = await Project.find({}, { title: 1 }).lean();
  if (!allProjects.length) throw new Error('没有项目');
  const explicitPid = arg('pid', '');
  if (!explicitPid && allProjects.length > 1) {
    console.error('库中有多部作品，请显式指定 --pid=<项目id> 以防误同步他书：');
    for (const p of allProjects) console.error(`  --pid=${String(p._id)}  《${p.title}》`);
    await mongoose.disconnect();
    process.exit(1);
  }
  const pid = explicitPid || String(allProjects[0]._id);
  // 按项目 ID 隔离断点进度与日志文件，严防多书互相跳过章节
  PROGRESS_FILE = `/tmp/novel_sync_progress_${pid}.json`;
  LOG_FILE = `/tmp/novel_sync_progress_${pid}.log`;
  const proj = await Project.findById(pid).lean();
  if (!proj) throw new Error('未找到指定项目：' + pid);
  const projJson = { title: proj.title, era: proj.era || '', volume: proj.volume || '', logline: proj.logline || '' };

  const docs = await Chapter.find({ projectId: pid }).sort({ order: 1 }).lean();
  const metas = docs.map((d) => ({
    _idObj: d._id,
    id: String(d._id),
    order: d.order,
    title: d.title,
    outline: d.outline || '',
    summary: d.summary || '',
    content: d.content || '',
    stateSnapshot: d.stateSnapshot || null,
  }));
  const chars = (await Character.find({ projectId: pid }).sort({ createdAt: 1 }).lean()).map((c) => ({
    _idObj: c._id, id: String(c._id), name: c.name, alias: c.alias || '', role: c.role || '', camp: c.camp || '', status: c.status || '在场',
  }));
  const timelineList = (await Timeline.find({ projectId: pid }).lean()).map((t) => ({
    chapterId: String(t.chapterId || ''), source: t.source || '', date: t.date || '', title: t.title || '', place: t.place || '', content: t.content || '',
  }));

  const from = Number(arg('from', '1')) || 1;
  const to = Number(arg('to', String(metas.length))) || metas.length;
  const progress = hasFlag('no-resume') ? { done: [], failed: {}, stats: {} } : loadProgress();
  const doneSet = new Set(progress.done || []);
  if (!progress.done) progress.done = [];

  log(`开始：项目《${proj.title}》 章节 ${metas.length}，范围 ${from}—${to}，续跑跳过 ${doneSet.size} 章，人物库 ${chars.length} 人`);
  let okCount = 0, failCount = 0, newCharCount = 0, totalTokens = 0;

  for (let idx = 0; idx < metas.length; idx++) {
    const ch = metas[idx];
    if (ch.order < from || ch.order > to) continue;
    if (doneSet.has(ch.order)) continue;
    const srcText = String(ch.content || '').trim() ? ch.content : String(ch.summary || ch.outline || '');
    if (!String(srcText).trim()) { log(`第${ch.order}章 无正文/摘要，跳过`); continue; }
    const hasContent = !!String(ch.content || '').trim();
    const clipped = clipHeadTail(hasContent ? String(ch.content) : String(srcText), 10000, 0.3);
    const oldSummary = String(ch.summary || '').trim();
    const anchorText = buildTimeAnchor(projJson, metas, idx, timelineList);
    const charList = chars.map((c) => `${c.name}${c.alias ? '（' + c.alias + '）' : ''}｜${c.role || ''}｜${c.camp || ''}｜${c.status}`).join('\n');

    const system =
      `你是长篇历史小说《${proj.title}》的设定与大纲同步编辑。` +
      (proj.era ? '时代：' + proj.era + '。' : '') +
      '你的任务：读完本章正文，把新出现的剧情与人物整理成可写回数据库的结构化结果。铁律：' +
      '只写正文里真实发生或明确交代的事，不推断后续、不编造；' +
      '新增人物只列本章首次出现、且不在「已有人物名单」里的人；' +
      '人物状态变化只列名单里确有、且本章发生了明确状态变化（如死亡、离场、身份改变）的人，name 必须与名单完全一致；' +
      '事件 date 必须顺着时间锚点往后推，严格使用本书当前朝代年号，不得把年代写回开篇年份或错用他朝年号；' +
      '只输出 JSON，不要解释。';
    const prompt =
      `【章节】${ch.title}\n` +
      (anchorText ? `【时间锚点（事件 date 必须顺此往后推，正文没写年份就沿用锚点年号+本章月份，严禁默认写开篇年份）】${anchorText}\n` : '') +
      `【本章正文】\n<<<正文开始>>>\n${clipped}\n<<<正文结束>>>\n\n` +
      (oldSummary ? `【本章现有摘要（仅供参考，可覆盖）】\n${oldSummary}\n\n` : '') +
      `【已有人物名单（新增人物必须不在此列；状态变化必须用这里的精确名字）】\n${charList || '（空）'}\n\n` +
      '请输出一个 JSON 对象（字段如下）：\n' +
      '{"newCharacters":[{"name":"姓名","alias":"字号/别称(可空)","role":"身份/职业","camp":"阵营/归属","status":"在场","age":"年龄(数字或空)","appearance":"外貌/标志物(1句)","personality":"性格(1句)","relations":"人物关系(1句)","firstChapter":"首次出场(如 第3章 标题)","tags":"标签(逗号分隔)","notes":"作者备注(剧情用途,1句)"}],' +
      '"characterUpdates":[{"name":"名单里的精确名字","status":"死亡|离场|在场(发生了状态变化才填)","role":"新身份(可选,可空)","relations":"新增关系(可选,可空)","notes":"状态变化备注(可选,可空)"}],' +
      '"events":[{"date":"故事内时间（顺延时间锚点，严格使用本书朝代年号+月份，不留空）","title":"事件标题(12-24字)","place":"地点(可空)","characters":"涉及人物(逗号分隔)","content":"一句话事件描述(30-80字)"}],' +
      '"summary":"本章摘要(150-250字,反映本章实际写成的剧情:开场场景、核心事件与转折、收束,便于 AI 据此续写下一章)",' +
      '"outlineImpact":"本章剧情对总纲/后续章节的影响提示(30-80字,如 某人已死亡后续需调整、某伏笔已部分揭示;没有可写 无)"}\n' +
      '要求：newCharacters 只列本章首次出场的新人物（若没有给空数组 []）；characterUpdates 只列有明确状态变化的（若没有给空数组 []）；events 提取 1-3 条最重要的故事事件（若只有氛围没有明确事件可只给 1 条）；summary 必须完整、能撑起续写；只输出 JSON。';

    const t0 = Date.now();
    try {
      let obj = null, outUse = null, lastErr = null;
      for (let attempt = 0; attempt < 3 && !obj; attempt++) {
        try {
          const out = await chat({
            messages: [ { role: 'system', content: system }, { role: 'user', content: prompt } ],
            temperature: 0.35,
            maxTokens: 3000,
            json: true,
            disableThinking: true,
            timeoutMs: 180000,
          });
          outUse = out.usage || null;
          obj = parseJsonLoose(out.content);
          if (!obj || typeof obj !== 'object') { lastErr = new Error('JSON 解析失败'); obj = null; await sleep(1500); }
        } catch (e) {
          lastErr = e;
          await sleep(2500 * (attempt + 1));
        }
      }
      if (!obj) throw lastErr || new Error('同步失败');

      // 1) 新增人物（过滤群体/描述性条目 + 近名去重）
      const added = [];
      const newChars = (Array.isArray(obj.newCharacters) ? obj.newCharacters : []).filter((x) => x && String(x.name || '').trim());
      for (const nc of newChars) {
        const name = String(nc.name).trim().slice(0, 40);
        if (!name) continue;
        if (/[（(]/.test(name) || /(等人|众人|人们|一伙|一帮|数人|多人|三人|两人|四人|手下|喽啰|官兵|路人|百姓|难民)$/.test(name)) continue;
        if (chars.some((c) => c.name === name)) continue;
        if (chars.some((c) => c.name.length >= 2 && name.length >= 2 && (c.name.includes(name) || name.includes(c.name)))) continue;
        const doc = await Character.create({
          projectId: pid,
          name,
          alias: String(nc.alias || '').trim().slice(0, 40),
          role: String(nc.role || '').trim().slice(0, 80),
          camp: String(nc.camp || '').trim().slice(0, 80),
          status: ['在场', '离场', '死亡'].includes(nc.status) ? nc.status : '在场',
          age: String(nc.age || '').trim().slice(0, 12),
          appearance: String(nc.appearance || '').trim().slice(0, 200),
          personality: String(nc.personality || '').trim().slice(0, 200),
          relations: String(nc.relations || '').trim().slice(0, 200),
          firstChapter: String(nc.firstChapter || '').trim().slice(0, 60) || `第${ch.order}章`,
          tags: String(Array.isArray(nc.tags) ? nc.tags.join(', ') : nc.tags || '').trim().slice(0, 120),
          notes: String(nc.notes || '').trim().slice(0, 200),
        });
        chars.push({ _idObj: doc._id, id: String(doc._id), name: doc.name, alias: doc.alias, role: doc.role, camp: doc.camp, status: doc.status });
        added.push(name);
      }
      newCharCount += added.length;

      // 2) 已有人物状态变化（死亡不可逆）
      const updated = [];
      for (const cu of Array.isArray(obj.characterUpdates) ? obj.characterUpdates : []) {
        const name = String((cu && cu.name) || '').trim();
        if (!name) continue;
        const target = chars.find((c) => c.name === name);
        if (!target) continue;
        const patch = {};
        if (['在场', '离场', '死亡'].includes(cu.status) && !(target.status === '死亡' && cu.status !== '死亡')) patch.status = cu.status;
        if (cu.role && String(cu.role).trim()) patch.role = String(cu.role).trim().slice(0, 80);
        if (cu.relations && String(cu.relations).trim()) patch.relations = String(cu.relations).trim().slice(0, 200);
        if (cu.notes && String(cu.notes).trim()) patch.notes = String(cu.notes).trim().slice(0, 200);
        if (Object.keys(patch).length) {
          await Character.updateOne({ _id: target._idObj, projectId: pid }, { $set: patch });
          Object.assign(target, patch);
          updated.push(`${name}${patch.status ? '→' + patch.status : ''}`);
        }
      }

      // 3) 时间线（正文）
      const evs = (Array.isArray(obj.events) ? obj.events : []).filter((e) => e && String(e.title || '').trim()).slice(0, 4);
      const hash = sha1Short('正文|' + (hasContent ? String(ch.content) : String(srcText)));
      await Timeline.deleteMany({ projectId: pid, chapterId: ch.id, source: { $in: ['正文', '摘要'] } });
      if (evs.length) {
        const tlDocs = evs.map((e) => ({
          projectId: pid,
          date: String(e.date || '').trim().slice(0, 40) || '章节内',
          title: String(e.title).trim().slice(0, 60),
          place: String(e.place || '').trim().slice(0, 40),
          characters: Array.isArray(e.characters) ? e.characters.join(', ').slice(0, 120) : String(e.characters || '').trim().slice(0, 120),
          chapterId: ch.id,
          content: String(e.content || '').trim().slice(0, 500),
          source: hasContent ? '正文' : '摘要',
          sourceHash: hash,
        }));
        await Timeline.insertMany(tlDocs);
        for (const d of tlDocs) timelineList.push({ chapterId: ch.id, source: d.source, date: d.date, title: d.title, place: d.place, content: d.content });
      }

      // 4) 摘要
      let summaryUpdated = false;
      const newSummary = String(obj.summary || '').trim();
      if (newSummary && newSummary !== oldSummary) {
        await Chapter.updateOne({ _id: ch._idObj, projectId: pid }, { $set: { summary: newSummary } });
        ch.summary = newSummary;
        summaryUpdated = true;
      }

      // 5) 结构化事实快照
      let snapOk = false, snapTime = '';
      if (hasContent) {
        try {
          const prevSnap = idx > 0 ? metas[idx - 1].stateSnapshot : null;
          const snapRes = await extractStateSnapshot({ project: projJson, ch: { title: ch.title }, prevSnapshot: prevSnap, text: String(ch.content), anchorText });
          if (snapRes && snapRes.snapshot) {
            await Chapter.updateOne({ _id: ch._idObj, projectId: pid }, { $set: { stateSnapshot: snapRes.snapshot, stateSnapshotHash: sha1Short('snap|' + String(ch.content)) } });
            ch.stateSnapshot = snapRes.snapshot;
            snapOk = true;
            snapTime = String(snapRes.snapshot.time || '').slice(0, 30);
          }
        } catch (e) { /* 快照失败不阻塞 */ }
      }

      const tokens = (outUse && (outUse.total_tokens || 0)) || 0;
      totalTokens += tokens;
      okCount++;
      progress.done.push(ch.order);
      delete progress.failed[ch.order];
      progress.stats[ch.order] = { newChars: added, updates: updated.length, events: evs.length, summaryUpdated, snapOk, tokens };
      saveProgress(progress);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      log(`#${ch.order} ${ch.title} OK ${secs}s | 新人物[${added.join('、')}] 更新${updated.length} 事件${evs.length} 摘要${summaryUpdated ? '✓' : '-'} 快照${snapOk ? '✓ ' + snapTime : '✗'} | tok ${tokens} | 锚:${anchorText.slice(0, 60)}`);
    } catch (e) {
      failCount++;
      progress.failed[ch.order] = String((e && e.message) || e).slice(0, 200);
      saveProgress(progress);
      log(`#${ch.order} ${ch.title} FAIL：${(e && e.message) || e}`);
    }
    await sleep(250);
  }
  log(`完成：本轮成功 ${okCount}，失败 ${failCount}，新增人物 ${newCharCount}，token 合计 ${totalTokens}；累计完成 ${progress.done.length}/${metas.length}`);
  if (Object.keys(progress.failed).length) log('失败章节：' + JSON.stringify(progress.failed));
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error('批量同步中断：', e);
  try { await mongoose.disconnect(); } catch (_) { /* ignore */ }
  process.exit(1);
});
