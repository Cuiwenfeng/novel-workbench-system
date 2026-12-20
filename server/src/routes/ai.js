import { Router } from 'express';
import crypto from 'node:crypto';
import { Chapter, Timeline, Character, Memory } from '../models.js';
import { aiStatus, chat } from '../services/ai.js';
import { loadProjectData } from '../services/data.js';
import { buildContextText, parseMods, DEFAULT_MODS, summarizeSources } from '../services/context.js';
import { asyncH, HttpError, countWords, dateStr } from '../utils.js';

/* ================================================================
 * 公共 AI 接口（挂在 /api/ai）
 *   GET  /api/ai/status  → 是否配置 Key、模型名（不返回 Key 明文）
 *   POST /api/ai/chat    → 通用对话（弹窗「AI 补全空字段」、连接测试等）
 * ================================================================ */
export const aiPublicRouter = Router();

aiPublicRouter.get('/status', (req, res) => {
  res.json(aiStatus());
});

aiPublicRouter.post(
  '/chat',
  asyncH(async (req, res) => {
    const body = req.body || {};
    let messages;
    if (Array.isArray(body.messages) && body.messages.length) {
      messages = body.messages
        .filter((m) => m && m.role && m.content)
        .map((m) => ({ role: String(m.role), content: String(m.content) }));
    } else {
      const prompt = String(body.prompt || '').trim();
      if (!prompt) throw new HttpError(400, '缺少 prompt');
      messages = [];
      if (body.system) messages.push({ role: 'system', content: String(body.system) });
      messages.push({ role: 'user', content: prompt });
    }
    if (!messages.length) throw new HttpError(400, 'messages 为空');
    const out = await chat({
      messages,
      temperature: body.temperature === undefined ? 0.8 : Math.max(0, Math.min(2, Number(body.temperature) || 0)),
      maxTokens: Number(body.max_tokens) || 1024,
      json: !!body.json,
    });
    res.json({ content: out.content, usage: out.usage, model: out.model });
  })
);

/* ================================================================
 * 项目级 AI 接口（挂在 /api/projects/:pid）
 *   POST /api/projects/:pid/ai/write   → 续写 / 按摘要写初稿 / 润色 / 一致性检查 / 自由指令
 *   POST /api/projects/:pid/ai/summary → 用章节正文提炼「本章摘要」
 * ================================================================ */
export const aiProjectRouter = Router({ mergeParams: true });

const AI_TASKS = ['continue', 'fromSummary', 'polish', 'check', 'free'];

function systemBase(project) {
  return (
    `你是长篇历史小说《${project.title}》的共创作者与资深编辑（笔名“小智”）。` +
    (project.volume ? `当前卷：${project.volume}。` : '') +
    (project.era ? `时代背景：${project.era}。` : '') +
    '\n【全库资料铁律（严禁乱造）】\n' +
    '1. 必须严格串联并遵守下方全库上下文中的全部资料（大纲与资料库、章节目录与前后章衔接、全人物库、世界观设定、史实背景与故事时间线、伏笔台、长期记忆与写作约定）。\n' +
    '2. 人物姓名、字号、年龄、身份、阵营、关系、出场状态（在场/离场/死亡）及历史人物生卒区间必须严格以数据库为准：禁止凭空捏造重要新人物，禁止让离场/死亡人物未经安排直接出场，禁止篡改既有设定。\n' +
    '3. 历史年份、事件、官职、地理、物价兵力、金融制度与海商规则必须严格对照世界观、史实时间线与资料库，不混用清代官职/称谓，不出现夸张数据。\n' +
    '4. 剧情必须严密承接上一章与大纲细纲，不要越过下一章预定的主线节点；伏笔台里未到回收章节的伏笔绝不提前揭晓，已回收伏笔不重复触发。\n' +
    '5. 仅对资料未细化的日常微末动作、器物氛围做不冲突的自然补白；绝不编造核心设定、历史年份或关键人物关系。\n' +
    '【文笔与去 AI 味铁律】\n' +
    '6. 文风对标柯山梦《晚明》的粗粝写实与硬核细节、贼道三痴的细腻风物与克制留白；有人味、有烟火气，人物情绪和过渡必须自然渐进，切忌突兀。\n' +
    '7. 严禁无病呻吟的 AI 感叹与高频套话（如“深吸一口气”“眼神一凛”“嘴角勾起一抹冷笑”“空气仿佛凝固”“一股难以言喻的情绪”“不仅……而且……更……”“他知道，一切才刚刚开始”）；心理描写不超过三行，一律转为具体动作、物件、神态与简短留白对话。\n' +
    '8. 严守明代语言基准：不使用现代商业/互联网词汇（公司/股权/CEO/报表/现金流/KPI 等一律换为字号、股分、财副、账册、头寸、考成…）；收尾要顺水推舟、自然留余味，绝不生硬强行抛钩子。'
  );
}

/* ================================================================
 * 章节写作思路生成（打开 AI 助手自动触发，依据总纲 + 本章简介 + 全库资料）
 *   POST /api/projects/:pid/ai/plan  body: { chapterId, force?, withLibrary?, instruction? }
 * ================================================================ */
aiProjectRouter.post(
  '/ai/plan',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const chapterId = String(body.chapterId || '');
    if (!chapterId) throw new HttpError(400, '缺少 chapterId');

    const chDoc = await Chapter.findOne({ _id: chapterId, projectId: p._id }).select('-discussions');
    if (!chDoc) throw new HttpError(404, '章节不存在');

    const withLib = body.withLibrary !== false;
    const extra = String(body.instruction || '').trim();
    const prevDoc = await Chapter.findOne({
      projectId: p._id,
      $or: [{ order: { $lt: chDoc.order } }, { order: chDoc.order, createdAt: { $lt: chDoc.createdAt } }],
    })
      .select('title summary content')
      .sort({ order: -1, createdAt: -1 });
    const prevSig = prevDoc ? String(prevDoc.content || '').slice(-300) + '|' + String(prevDoc.summary || '') : '';
    const planHash = sha1Short(`${chDoc.title}|${chDoc.summary || ''}|${prevSig}|${withLib ? 'lib1' : 'lib0'}`);

    if (!body.force && !extra && chDoc.writingPlan && chDoc.writingPlanHash === planHash) {
      return res.json({
        plan: chDoc.writingPlan,
        cached: true,
        chapterId,
      });
    }

    const data = await loadProjectData(p._id);
    const chapters = data.chapters;
    const chIdx = chapters.findIndex((c) => c.id === chapterId);
    const prevCh = chIdx > 0 ? chapters[chIdx - 1] : null;
    const nextCh = chIdx >= 0 && chIdx < chapters.length - 1 ? chapters[chIdx + 1] : null;

    const mods = { ...DEFAULT_MODS, chapterBody: false, library: withLib };
    const sources = summarizeSources(data, mods);

    const ctx = buildContextText(p.toJSON(), data, { chapterId, mods });
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    const existingBody = String(chDoc.content || '').trim();
    const taskBlock =
      `【任务：制定本章「2500—3000 字」整章写作思路】\n` +
      `当前章节：${chDoc.title}（第 ${chIdx + 1} / ${chapters.length} 章，当前已写 ${countWords(existingBody)} 字）\n` +
      `本章简介 / 细纲：\n${chDoc.summary || '（暂无简介，请严格依据总纲里对应的分章细纲与上下章衔接拟定）'}\n` +
      (prevCh ? `\n上一章（${prevCh.title}）摘要：${prevCh.summary || '（无）'}\n` : '') +
      (nextCh ? `下一章（${nextCh.title}）摘要（切勿抢写）：${nextCh.summary || '（无）'}\n` : '') +
      (existingBody
        ? `\n本章已有草稿节选：\n<<<已有草稿>>>\n${existingBody.slice(0, 1500)}\n<<<结束>>>\n`
        : '') +
      (extra ? `\n作者特别要求（必须体现进思路）：\n${extra}\n` : '') +
      `\n请严格结合全库总纲、本章简介、人物库、世界观、史实与故事时间线、伏笔台，输出一份清晰、可直接用来扩写成 2500—3000 字整章正文的【本章写作思路】（总字数控制在 450—700 字，简洁干练、无废话）：\n` +
      `一、本章定位与资料锚点（2—3 句：承接前文什么，本章涉及哪些已登记人物/地点/物价/伏笔边界，绝不越界写到下一章）\n` +
      `二、四段场景节拍（按 2500—3000 字合理配比，写清每段怎么展开细节、不流水账）：\n` +
      `  1. 开场落点（约 450—550 字）：具体感官/动作/环境切入，状态过渡自然不突兀\n` +
      `  2. 推进与阻力（约 800—950 字）：核心事件展开、人物交锋、生活/算账/考据细节\n` +
      `  3. 波折与深化（约 800—950 字）：阻力升级、破局切口或意外变化，写出人物分寸与人味\n` +
      `  4. 自然收束（约 400—550 字）：顺水推舟收尾，留生活余味或自然悬念，不强行抛钩子\n` +
      `三、本章文笔与避坑提醒（2—3 条具体提醒：如禁止无病呻吟的 AI 感叹、需要避开的现代词/穿帮点、哪位角色说话要带什么口吻）\n` +
      `直接输出上述三部分纯文本，不要客套话。`;

    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## 全库资料与长期记忆（上下文包，约 ${countWords(ctx)} 字）\n${ctx}`;
    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: taskBlock },
      ],
      temperature: 0.55,
      maxTokens: 1600,
      timeoutMs: 120000,
    });

    const plan = out.content.trim();
    chDoc.writingPlan = plan;
    chDoc.writingPlanHash = planHash;
    await chDoc.save();

    res.json({
      plan,
      cached: false,
      chapterId,
      usage: out.usage,
      model: out.model,
      contextWords: countWords(ctx),
      sources,
    });
  })
);

aiProjectRouter.post(
  '/ai/write',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const task = AI_TASKS.includes(body.task) ? body.task : 'fromSummary';
    const data = await loadProjectData(p._id);
    const chapters = data.chapters;
    const ch = chapters.find((c) => c.id === String(body.chapterId || '')) || null;

    // 1) 上下文包：默认串联全库所有资料（含大纲/资料库、章节、人物、世界观、史实+故事时间线、伏笔、记忆）
    const rawMods = Array.isArray(body.mods) ? body.mods.join(',') : body.mods;
    const mods = rawMods ? parseMods(rawMods) : { ...DEFAULT_MODS };
    mods.chapterBody = false;
    if (body.withLibrary === false) mods.library = false;
    else if (body.withLibrary === true) mods.library = true;
    const ctx = buildContextText(p.toJSON(), data, { chapterId: ch ? ch.id : '', mods });
    const sources = summarizeSources(data, mods);

    const content = ch ? String(ch.content || '') : '';
    const selection = String(body.selection || '');
    const instruction = String(body.instruction || '').trim();
    const writingPlan = String(body.writingPlan !== undefined ? body.writingPlan : (ch && ch.writingPlan) || '').trim();
    const defaultWords = task === 'fromSummary' ? 2800 : 1000;
    const targetWords = Math.min(6000, Math.max(200, Number(body.targetWords) || defaultWords));

    // 如果前端修改了写作思路，顺手持久化保存回章节
    if (ch && body.writingPlan !== undefined && writingPlan !== String(ch.writingPlan || '').trim()) {
      Chapter.updateOne({ _id: ch.id, projectId: p._id }, { $set: { writingPlan } }).catch(() => {});
    }

    // 2) 写作约定（system 里再强调一遍，DeepSeek 对 system 指令遵循更好）
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    // 3) 任务块
    let taskBlock = '';
    let temperature = 0.92;
    let maxTokens = 2400;

    if (task === 'continue') {
      const tail = content.length > 8000 ? content.slice(-8000) : content;
      taskBlock =
        `【任务：按写作思路续写当前章节】\n章节：${ch ? ch.title : '（未指定）'}\n` +
        `下面附上本章已写正文${tail ? `（已写 ${countWords(content)} 字，以下为${content.length > 8000 ? '末尾' : '全文'}）` : '（本章尚未着笔——请严格依据总纲、写作思路与本章简介开写）'}：\n` +
        `<<<正文开始>>>\n${tail || '（空）'}\n<<<正文结束>>>\n` +
        (ch && ch.summary ? `\n本章简介 / 细纲：\n${ch.summary}\n` : '') +
        (writingPlan ? `\n本章写作思路（按此节拍推进，已完成部分勿重复）：\n${writingPlan}\n` : '') +
        `\n请${tail ? '紧接正文' : '从本章开头'}续写约 ${targetWords} 字：严格依据全库已有大纲、人物、世界观、时间线、伏笔与资料库，不凭空乱造人物或设定；` +
        `过渡自然克制，用具体动作、物件、感官和简短明代口吻对话撑开画面，拒绝无病呻吟的 AI 感叹与生硬强行钩子；每段 2—5 句，段间空行。` +
        `直接输出小说正文，不要任何解释、标题、序号或 Markdown 标记。` +
        (instruction ? `\n作者额外要求（最高优先级）：${instruction}` : '');
      maxTokens = Math.min(8192, Math.max(2400, Math.round(targetWords * 2.2)));
    } else if (task === 'fromSummary') {
      const hasDraft = !!content.trim();
      const draftBlock = hasDraft
        ? `\n本章当前已有正文草稿（共 ${countWords(content)} 字，请保留其中合理的桥段与细节，在此基础上自然衔接、扩充并完善成完整一章）：\n<<<已有草稿开始>>>\n${content.slice(0, 8000)}\n<<<已有草稿结束>>>\n`
        : '';
      const minWords = Math.max(2400, targetWords - 200);
      const maxWords = targetWords + 250;
      taskBlock =
        `【任务：按总纲、本章简介与写作思路完善整章（硬性目标：${minWords}—${maxWords} 汉字）】\n` +
        `章节：${ch ? ch.title : '（未指定）'}\n` +
        `本章简介 / 细纲：\n${(ch && ch.summary) || '（无摘要，请严格按全库总纲与上下章衔接推进本章）'}\n` +
        (writingPlan ? `\n本章写作思路（请严格按此四段节拍充分展开每一幕，不要压缩成梗概）：\n${writingPlan}\n` : '') +
        draftBlock +
        `\n【整章写作要求】\n` +
        `1. 篇幅必须扎实（硬性字数线 ${minWords}—${maxWords} 汉字，严禁写到 2000 字就提前收尾）：把四段节拍真正演透（约 第一幕 550—650 字 + 第二幕 800—950 字 + 第三幕 800—950 字 + 第四幕 450—550 字），靠扎实的环境物候、人物小动作、银钱/器物/生活细节与克制而有潜台词的对话撑满篇幅，绝不注水也绝不走马观花记流水账。\n` +
        `2. 严守全库资料：严格对照大纲、人物库、世界观、史实年表、故事时间线与伏笔台，绝不乱造重要人物或设定，不越界抢写下一章内容。\n` +
        `3. 文风与过渡：对标柯山梦《晚明》与贼道三痴质感，人物状态切换与适应过程必须自然平顺、不突兀；心理描写克制（不超过三行），拒绝“深吸一口气/眼神一凛/嘴角冷笑/空气凝固”等无病呻吟的 AI 感叹与总结升华。\n` +
        `4. 自然收束：结尾顺着本场动作、物件或一句留白对话自然落地，有余味即可，切忌强行硬拗悬念钩子。\n` +
        `5. 格式纯净：直接输出完整小说正文，段间空行，不要任何章节标题、小节编号、解释说明或 Markdown 标记。` +
        (instruction ? `\n\n【作者特别要求（最高优先级，务必落实）】\n${instruction}` : '');
      maxTokens = Math.min(8192, Math.max(5800, Math.round(targetWords * 2.4)));
    } else if (task === 'polish') {
      const src = selection || content;
      if (!src.trim()) throw new HttpError(400, '没有可润色的正文：请先在写作台写一些内容');
      const clipped = src.length > 12000 ? src.slice(0, 12000) : src;
      taskBlock =
        `【任务：润色去 AI 味】\n下面是要润色的文字${selection ? '（章节节选）' : '（整章正文）'}：\n` +
        `<<<原文开始>>>\n${clipped}\n<<<原文结束>>>\n\n` +
        `请按写作约定与柯山梦《晚明》/贼道三痴语感润色：只改语言（去除无病呻吟的 AI 感叹、现代词与翻译腔、压缩多余心理描写、去掉生硬总结句和强行钩子、让对话短促克制、形容词换成具体动作或物件），` +
        `不改变情节、信息、人物关系与字数量级，不凭空添造设定。直接输出润色后的正文，不要解释、不要标题。` +
        (instruction ? `\n额外要求：${instruction}` : '');
      temperature = 0.78;
      maxTokens = Math.min(8192, Math.round(countWords(clipped) * 2.2) + 400);
    } else if (task === 'check') {
      const bodyText = content.length > 10000 ? content.slice(0, 10000) : content;
      const subject = bodyText || (ch && ch.summary) || '（空）';
      taskBlock =
        `【任务：全库一致性与去 AI 味检查】\n请严格对照上下文包里的全套数据库资料（总纲、历史人物使用表、写作约定、人物卡、世界观、伏笔、史实与故事时间线），检查本章${bodyText ? '已写正文' : '摘要大纲（正文尚未写）'}：\n` +
        `<<<待检查内容开始>>>\n${subject}\n<<<待检查内容结束>>>\n\n` +
        `输出一份简要报告（不要重写正文），按序列出：1）AI 味套话 / 无病呻吟感叹 / 心理描写过长 / 强行钩子（原句 → 改法）；2）现代词或明清官职/称谓/物价穿帮（原句 → 替换建议）；3）人设、口吻或出场状态不符（对照人物库）；4）时间线、史实或大纲硬边界风险（对照史实年表与资料库）；5）伏笔照应与节奏建议。` +
        `某项没有问题就写“无”。全文控制在 550 字内，直接输出报告。` +
        (instruction ? `\n额外要求：${instruction}` : '');
      temperature = 0.35;
      maxTokens = 1600;
    } else {
      taskBlock =
        `【任务：按作者指令协助】\n当前章节：${ch ? ch.title : '（未指定）'}\n` +
        (ch && ch.summary ? `本章摘要：${ch.summary}\n` : '') +
        (writingPlan ? `本章写作思路：\n${writingPlan}\n` : '') +
        (content ? `\n本章已写正文（节选）：\n<<<正文开始>>>\n${content.slice(-4000)}\n<<<正文结束>>>\n` : '') +
        `\n作者指令：${instruction || '请基于全库大纲、人物、世界观与本章摘要，给出本章接下来的 3 个情节走向建议（每个 80 字内），并标出各自引用的设定及对伏笔的影响。'}`;
      temperature = 0.88;
      maxTokens = 2800;
    }

    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## 全库资料与长期记忆（上下文包，约 ${countWords(ctx)} 字）\n${ctx}`;
    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: taskBlock },
      ],
      temperature,
      maxTokens: Math.min(8192, Math.max(256, maxTokens)),
      timeoutMs: 240000,
    });

    res.json({
      content: out.content,
      usage: out.usage,
      model: out.model,
      task,
      chapterId: ch ? ch.id : '',
      contextWords: countWords(ctx),
      sources,
    });
  })
);

/* ================================================================
 * 写作讨论与实时改稿（按章节持久化多轮对话 + 全库串联 + 一键应用修改）
 *   GET    /api/projects/:pid/chapters/:id/discussions         → 获取本章讨论记录
 *   DELETE /api/projects/:pid/chapters/:id/discussions         → 清空本章讨论记录
 *   PATCH  /api/projects/:pid/chapters/:id/discussions/:msgId  → 标记改稿已应用
 *   POST   /api/projects/:pid/ai/discuss                       → 发送讨论消息并获取建议/修改稿
 * ================================================================ */
function parseDiscussOutput(raw) {
  const full = String(raw || '').trim();
  const re = /<<<(替换选段|修改正文|追加正文|修改摘要)>>>\s*([\s\S]*?)\s*<<<结束>>>/;
  const m = full.match(re);
  if (!m) {
    return { content: full, editMode: '', editText: '' };
  }
  const tagMap = {
    替换选段: 'replace_selection',
    修改正文: 'replace_all',
    追加正文: 'append',
    修改摘要: 'summary',
  };
  const editMode = tagMap[m[1]] || 'replace_all';
  const editText = String(m[2] || '').trim();
  const display = full.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  const fallbackDesc = {
    replace_selection: '已生成选中片段的修改版本，可在下方微调后一键替换选段：',
    replace_all: '已生成修改后的正文，可在下方微调后一键应用到正文：',
    append: '已生成续写/追加内容，可在下方微调后一键追加到正文末尾：',
    summary: '已生成修改后的本章摘要，可在下方一键更新本章摘要：',
  };
  return {
    content: display || fallbackDesc[editMode] || '已生成修改建议：',
    editMode,
    editText,
  };
}

aiProjectRouter.get(
  '/chapters/:id/discussions',
  asyncH(async (req, res) => {
    const doc = await Chapter.findOne({ _id: req.params.id, projectId: req.project._id }).select('discussions');
    if (!doc) throw new HttpError(404, '章节不存在');
    res.json((doc.discussions || []).map((m) => (m.toJSON ? m.toJSON() : m)));
  })
);

aiProjectRouter.delete(
  '/chapters/:id/discussions',
  asyncH(async (req, res) => {
    const doc = await Chapter.findOne({ _id: req.params.id, projectId: req.project._id }).select('discussions');
    if (!doc) throw new HttpError(404, '章节不存在');
    doc.discussions = [];
    await doc.save();
    res.json({ ok: true });
  })
);

aiProjectRouter.patch(
  '/chapters/:id/discussions/:msgId',
  asyncH(async (req, res) => {
    const doc = await Chapter.findOne({ _id: req.params.id, projectId: req.project._id }).select('discussions');
    if (!doc) throw new HttpError(404, '章节不存在');
    const msg = doc.discussions.id(req.params.msgId);
    if (!msg) throw new HttpError(404, '讨论消息不存在');
    if (req.body && req.body.applied !== undefined) msg.applied = !!req.body.applied;
    await doc.save();
    res.json(msg.toJSON());
  })
);

aiProjectRouter.post(
  '/ai/discuss',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const chapterId = String(body.chapterId || '');
    const userMessage = String(body.message || '').trim();
    if (!chapterId) throw new HttpError(400, '缺少 chapterId');
    if (!userMessage) throw new HttpError(400, '请输入讨论内容或修改要求');

    const chDoc = await Chapter.findOne({ _id: chapterId, projectId: p._id });
    if (!chDoc) throw new HttpError(404, '章节不存在');

    const data = await loadProjectData(p._id);
    const mods = { ...DEFAULT_MODS, chapterBody: false };
    if (body.withLibrary === false) mods.library = false;
    else mods.library = true;
    const ctx = buildContextText(p.toJSON(), data, { chapterId, mods });
    const sources = summarizeSources(data, mods);

    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    const discussRules =
      '\n## 当前模式：边写边聊 · 实时讨论与改稿\n' +
      '- 作者正在写作台一边写作一边与你讨论剧情、人物、考据或修改正文。\n' +
      '- 你必须严格依据上述全库资料回答与改稿，遇到设定依据可顺手点明来自哪条设定/人物/伏笔/时间线，绝不自己乱造。\n' +
      '- 若作者只是讨论构思、询问建议、核对设定或头脑风暴：直接简洁清晰地回复讨论即可，不要硬塞修改标记。\n' +
      '- **只要作者要求你修改、重写、润色、扩写、精简、续写正文或修改摘要（或明确要你把讨论方案落成正文）**，请先用 1—3 句简明说明改动要点，然后**务必**使用下方对应标记包裹**可直接落入编辑器的纯小说文本**（标记内部禁止放解释、标题、序号或 Markdown 符号）：\n' +
      '  1. 作者引用了【选中片段】且本次仅修改该片段：\n' +
      '<<<替换选段>>>\n（替换后的纯正文）\n<<<结束>>>\n' +
      '  2. 修改/重写整章正文：\n' +
      '<<<修改正文>>>\n（完整的新正文）\n<<<结束>>>\n' +
      '  3. 接在正文末尾续写/新增段落：\n' +
      '<<<追加正文>>>\n（待追加的新段落）\n<<<结束>>>\n' +
      '  4. 修改本章摘要/细纲：\n' +
      '<<<修改摘要>>>\n（新的本章摘要）\n<<<结束>>>\n' +
      '- 每次回复最多使用一个上述标记块。';

    const system = `${systemBase(p)}${discussRules}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## 全库资料与长期记忆（上下文包，约 ${countWords(ctx)} 字）\n${ctx}`;

    // 取最近 16 条历史讨论保持多轮连贯（旧消息仅带文本与改稿摘要，避免重复塞满整章正文）
    const prevMsgs = (chDoc.discussions || []).slice(-16).map((m) => {
      let text = m.content || '';
      if (m.role === 'user' && m.selection) {
        text = `【引用选段】\n${m.selection.slice(0, 800)}\n\n${text}`;
      }
      if (m.role === 'assistant' && m.editText) {
        text = `${text}\n\n[上次提供的改稿内容（${countWords(m.editText)}字）]：\n${m.editText.slice(0, 2000)}`;
      }
      return { role: m.role, content: text };
    });

    const curContent = String(chDoc.content || '');
    const clippedBody = curContent.length > 14000 ? '……（前文略）\n' + curContent.slice(-14000) : curContent;
    const selection = String(body.selection || '').trim().slice(0, 4000);

    const turnPrompt =
      `【当前章节最新状态】\n` +
      `章节：${chDoc.title}（${chDoc.status}，共 ${countWords(curContent)} 字）\n` +
      `本章摘要：${chDoc.summary || '（无）'}\n` +
      `当前正文：\n<<<当前正文开始>>>\n${clippedBody || '（本章正文目前为空）'}\n<<<当前正文结束>>>\n` +
      (selection ? `\n【作者当前选中的正文片段（${countWords(selection)} 字）】\n<<<选中片段开始>>>\n${selection}\n<<<选中片段结束>>>\n` : '') +
      `\n【作者本次发言】\n${userMessage}`;

    const out = await chat({
      messages: [{ role: 'system', content: system }, ...prevMsgs, { role: 'user', content: turnPrompt }],
      temperature: 0.85,
      maxTokens: 4096,
      timeoutMs: 180000,
    });

    const parsed = parseDiscussOutput(out.content);

    // 持久化本轮对话到章节（保留最近 60 条）
    chDoc.discussions.push({
      role: 'user',
      content: userMessage,
      selection,
      createdAt: new Date(),
    });
    chDoc.discussions.push({
      role: 'assistant',
      content: parsed.content,
      editMode: parsed.editMode,
      editText: parsed.editText,
      applied: false,
      createdAt: new Date(),
    });
    if (chDoc.discussions.length > 60) {
      chDoc.discussions = chDoc.discussions.slice(-60);
    }
    await chDoc.save();

    const saved = chDoc.discussions.slice(-2).map((m) => m.toJSON());
    res.json({
      userMsg: saved[0],
      assistantMsg: saved[1],
      usage: out.usage,
      model: out.model,
      contextWords: countWords(ctx),
      sources,
    });
  })
);

aiProjectRouter.post(
  '/ai/summary',
  asyncH(async (req, res) => {
    const body = req.body || {};
    const data = await loadProjectData(req.project._id);
    const ch = data.chapters.find((c) => c.id === String(body.chapterId || ''));
    if (!ch) throw new HttpError(404, '章节不存在');
    const content = String(ch.content || '').trim();
    if (!content) throw new HttpError(400, '本章还没有正文，无法提炼摘要（可以先写几句，或用「AI 助手 → 按本章摘要写初稿」）');
    const clipped = content.length > 12000 ? content.slice(0, 12000) : content;

    const out = await chat({
      messages: [
        {
          role: 'system',
          content:
            '你是小说编辑，负责为章节写“本章摘要”，写入长期记忆供后续章节保持连贯。摘要要客观、具体，像写给作者自己的备忘录。',
        },
        {
          role: 'user',
          content:
            `章节标题：${ch.title}\n\n正文：\n<<<正文开始>>>\n${clipped}\n<<<正文结束>>>\n\n` +
            '请用 100—200 字写本章摘要：交代发生了什么、关键转折、人物状态变化、结尾留下的钩子。不要评价文笔，不要分点，不要小标题，直接输出摘要正文。',
        },
      ],
      temperature: 0.5,
      maxTokens: 700,
    });

    res.json({ summary: out.content.trim(), usage: out.usage, model: out.model });
  })
);

/* ================================================================
 * AI 生成人物（根据当前剧情，合理不突兀）
 *   POST /api/projects/:pid/ai/character
 *   body: { kind: '路人'|'配角'|'主角团', roleNeed?, chapterId? }
 *   → 返回 fields（作者可编辑后写入人物库 /characters）
 * ================================================================ */
const CHARACTER_KINDS = ['路人', '配角', '主角团'];
const CHARACTER_KIND_GUIDE = {
  路人: '一次性出场的小人物（商贩、船工、差役、牙婆、小吏、僧道等），只承担单一功能，用完即走；不要给完整人物弧光，但要给 1 个让人记住的小细节。',
  配角: '会反复出场、推动情节的角色，有清晰动机与立场，可与主角团或对手发生联系，但不能喧宾夺主。',
  主角团: '主角团队的正式成员，必须有明确技能/作用、可成长的弧线、以及与主角之间的利害或情感纽带；出场要自然，不能是天上掉下来的帮手。',
};

aiProjectRouter.post(
  '/ai/character',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const kind = CHARACTER_KINDS.includes(body.kind) ? body.kind : '路人';
    const roleNeed = String(body.roleNeed || '').trim().slice(0, 200);
    const data = await loadProjectData(p._id);

    // 当前章节上下文（优先正文，其次摘要）
    let chapterNo = '';
    let scene = '';
    if (body.chapterId) {
      const ch = data.chapters.find((c) => c.id === String(body.chapterId));
      if (ch) {
        chapterNo = ch.title || '';
        scene = String(ch.content || '').trim() || String(ch.summary || '').trim();
      }
    }
    const sceneClipped = scene.length > 3000 ? scene.slice(0, 3000) : scene;

    // 已有人物（避重名 / 冲突 / 突兀）
    const existing = data.characters
      .map((c) => `${c.name}${c.alias ? '（' + c.alias + '）' : ''}｜${c.role || ''}｜${c.camp || ''}`)
      .join('\n');

    const system =
      `你是长篇历史小说《${p.title}》的人物设定师。时代：天启二年（1622）前后，晚明，江南／闽南／海上。` +
      '铁律：名字要符合晚明汉人（松江、闽南）或日本、南洋的命名习惯，不能是现代感或网文感的名字；' +
      '身份、职业、口音要贴合「当前场景」的时空与阶层，不能突兀（例如松江市井不能突然冒出荷兰船长）；' +
      '人物与已有人物不得重名、不得与其设定冲突；' +
      '路人只给一个可记住的细节，主角团才给完整动机与成长空间。' +
      '只输出 JSON，不要任何解释。';

    const user =
      `【当前场景／剧情】（用于让人物自然出现，不要偏离）\n${chapterNo ? '章节：' + chapterNo + '\n' : ''}${sceneClipped || '（无，请按晚明天启二年松江府／海上的通用市井来设计）'}\n\n` +
      `【本作已有的人物（用于避重名、对齐设定）】\n${existing || '（尚无）'}\n\n` +
      `【作者要求】\n人物类型：${kind}\n` +
      (roleNeed ? `作者对该人物的作用／定位：${roleNeed}\n` : '') +
      `\n【该类型的人物要求】${CHARACTER_KIND_GUIDE[kind]}\n\n` +
      '请输出一个 JSON 对象，字段如下（字符串都要简洁、具体、可落地）：\n' +
      '{"name":"姓名（符合晚明命名，2—3 字为主，路人可用带职业的浑名如「王更夫」）",' +
      '"alias":"字号／别称（可空）",' +
      '"role":"身份／职业（简洁，如「吴淞口更夫」）",' +
      '"camp":"阵营／归属（如「松江府市井」「福宁号」「李旦集团」，路人就写所属地域或行当）",' +
      '"status":"在场",' +
      '"age":"年龄（数字，如 40）",' +
      '"appearance":"外貌／标志物（1 句，给一个可记住的细节）",' +
      '"personality":"性格（1 句）",' +
      '"relations":"人物关系（一句话，或「无」；主角团要写明与主角／他人的关系）",' +
      '"firstChapter":"首次出场（填「第N章 标题」或「第N章」，按当前场景判断）",' +
      '"tags":"标签（逗号分隔，如 路人,松江 或 主角团,账房）",' +
      '"notes":"作者备注（这个人物在剧情里怎么用、何时退场或成长，1 句）"}';

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.7,
      maxTokens: 900,
      json: true,
    });
    const obj = parseJsonLoose(out.content);
    if (!obj || typeof obj !== 'object') throw new HttpError(502, 'AI 返回格式无法解析，请重试');

    const fields = {
      name: String(obj.name || '').trim().slice(0, 40),
      alias: String(obj.alias || '').trim().slice(0, 40),
      role: String(obj.role || '').trim().slice(0, 80),
      camp: String(obj.camp || '').trim().slice(0, 80),
      status: ['在场', '离场', '死亡'].includes(obj.status) ? obj.status : '在场',
      age: String(obj.age || '').trim().slice(0, 12),
      appearance: String(obj.appearance || '').trim().slice(0, 200),
      personality: String(obj.personality || '').trim().slice(0, 200),
      relations: String(obj.relations || '').trim().slice(0, 200),
      firstChapter: String(obj.firstChapter || '').trim().slice(0, 60),
      tags: String(Array.isArray(obj.tags) ? obj.tags.join(', ') : obj.tags || '').trim().slice(0, 120),
      notes: String(obj.notes || '').trim().slice(0, 200),
    };
    if (!fields.name) throw new HttpError(502, 'AI 没有返回人物姓名，请重试');

    res.json({ fields, kind, usage: out.usage, model: out.model });
  })
);

/* ================================================================
 * AI 写「新人物在本章的自然出场」段落
 *   POST /api/projects/:pid/ai/character/entrance
 *   body: { chapterId, character: {...}, kind? }
 *   → 返回 text（150—280 字的出场正文，贴合本章剧情与文风，追加到本章正文）
 * ================================================================ */
aiProjectRouter.post(
  '/ai/character/entrance',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const data = await loadProjectData(p._id);
    const ch = data.chapters.find((c) => c.id === String(body.chapterId || ''));
    if (!ch) throw new HttpError(404, '章节不存在');

    const cf = body.character || {};
    const name = String(cf.name || '').trim();
    if (!name) throw new HttpError(400, '缺少人物姓名');
    const kind = CHARACTER_KINDS.includes(body.kind) ? body.kind : '路人';

    const content = String(ch.content || '').trim();
    const summary = String(ch.summary || '').trim();
    // 取正文结尾 1800 字作为衔接锚点（出场要接得上正在发生的事）
    const tail = content.length > 1800 ? content.slice(-1800) : content;

    const profile = [
      name + (cf.alias ? '（' + cf.alias + '）' : ''),
      cf.role ? '身份：' + cf.role : '',
      cf.camp ? '归属：' + cf.camp : '',
      cf.age ? '年龄：' + cf.age : '',
      cf.appearance ? '外貌／标志物：' + cf.appearance : '',
      cf.personality ? '性格：' + cf.personality : '',
      cf.relations ? '关系：' + cf.relations : '',
      cf.notes ? '剧情用途：' + cf.notes : '',
    ].filter(Boolean).join('\n');

    const entranceGuide = {
      路人: '路人只露一面：用一个动作、一句吆喝或一处小细节带过，让他完成该完成的作用就退场，不要给他名字之外的多余戏份，也不要让主角跟他推心置腹。',
      配角: '配角要立住立场：给他一两句能显出性格的话和一个具体动作，让他和主角产生一次有张力的接触，为日后反复出场留钩子。',
      主角团: '主角团首次登场要自然、有分量：交代他为何在此、带着什么本事或难处，与主角的第一回接触要落在利害或默契上，绝不纳头便拜、不一见如故。',
    }[kind];

    const system =
      `你是长篇历史小说《${p.title}》的正文续写者，文风基准：冷峻克制、短句、以具体动作和细节推进，不堆心理描写，不解释背景，不用现代词汇，人物不轻易表白心迹。` +
      '铁律：新人物必须「自然出现在本章正在发生的事里」，不能凭空蹦出来；不改动已有情节，不替主角做决定，不提前剧透后续；只输出可无缝接在正文后的出场段落，不要标题、不要引号外的说明、不要分点。';

    const user =
      `【章节】${ch.title}\n` +
      (summary ? `【本章简介】\n${summary}\n\n` : '') +
      `【本章正文结尾（新段落要自然接在它之后）】\n${tail ? '<<<正文结尾>>>\n' + tail + '\n<<<结束>>>\n\n' : '（本章正文尚为空，请写一段能自然开启本章、引出该人物的开场）\n\n'}` +
      `【要登场的新人物】\n${profile}\n\n` +
      `【人物类型】${kind}\n【出场写法】${entranceGuide}\n\n` +
      '请写 150—280 字的一到两段正文，让这个人物自然登场：先落在一个具体场景动作上，再让他与本章已有的人或事发生一点接触，最后收在一个不刻意的细节或半句对话上。直接输出正文，不要任何额外说明。';

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.75,
      maxTokens: 700,
    });
    const text = String(out.content || '').trim().replace(/^```(?:markdown)?\s*/i, '').replace(/```\s*$/i, '').trim();
    if (!text) throw new HttpError(502, 'AI 没有返回出场段落，请重试');

    res.json({ text, usage: out.usage, model: out.model });
  })
);

/* ================================================================
 * 故事时间线同步（跟着正文走）
 *   POST /api/projects/:pid/timeline/sync  body: { chapterId? }
 *   - 优先用章节正文（source=正文）；正文为空则用本章摘要（source=摘要）
 *   - 每章旧的故事事件（source in 正文/摘要）先删后插；内容 hash 未变则跳过（省 token）
 *   - 不传 chapterId 则同步全书所有有正文或摘要的章节（并发 3）
 * ================================================================ */
function sha1Short(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
}

function parseJsonLoose(raw) {
  const t = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(t);
  } catch (e) {
    /* fallthrough */
  }
  const m = t.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      return JSON.parse(m[0]);
    } catch (e) {
      /* ignore */
    }
  }
  return null;
}

async function syncOneChapter(project, ch, charNames) {
  const hasContent = !!(ch.content || '').trim();
  const srcText = hasContent ? ch.content : ch.summary || '';
  const source = hasContent ? '正文' : '摘要';
  const hash = sha1Short(source + '|' + srcText);
  const old = await Timeline.find({ projectId: project._id, chapterId: ch.id, source: { $in: ['正文', '摘要'] } });
  if (old.length && old.every((t) => t.sourceHash === hash)) {
    return { chapterId: ch.id, title: ch.title, status: 'skipped', created: 0, events: [] };
  }
  const clipped = srcText.length > 6000 ? srcText.slice(0, 6000) : srcText;
  const system =
    `你是长篇历史小说《${project.title}》的时间线编辑。${project.era ? '时代：' + project.era + '。' : ''}` +
    '你的任务：从给定章节文本中提取“故事时间线事件”，只输出 JSON，不要解释。';
  const prompt =
    `章节：${ch.title}\n文本类型：${hasContent ? '正文' : '章节摘要 / 细纲'}\n<<<文本开始>>>\n${clipped}\n<<<文本结束>>>\n` +
    (charNames ? `主要人物名单（characters 字段优先使用这些名字）：${charNames}\n` : '') +
    '请提取 1—3 条最重要的故事事件（若文本只有开场氛围没有明确事件，可只提 1 条概括）。返回 JSON 对象：\n' +
    '{"events":[{"date":"故事内时间（如 天启二年 六月；文本未提及就留空串）","title":"事件标题（12—24 字）","place":"地点（可空）","characters":"涉及人物（逗号分隔，尽量用名单里的名字）","content":"一句话事件描述（30—80 字）"}]}\n' +
    '要求：只写文本里真实发生或明确计划的事，不推断后续；不要重复；只输出 JSON。';
  const out = await chat({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    temperature: 0.3,
    maxTokens: 1200,
    json: true,
  });
  const obj = parseJsonLoose(out.content);
  const rawEvents = obj && Array.isArray(obj.events) ? obj.events : [];
  const evs = rawEvents.filter((e) => e && String(e.title || '').trim()).slice(0, 4);
  if (!evs.length) return { chapterId: ch.id, title: ch.title, status: 'empty', created: 0, events: [], usage: out.usage };
  await Timeline.deleteMany({ projectId: project._id, chapterId: ch.id, source: { $in: ['正文', '摘要'] } });
  const docs = evs.map((e) => ({
    projectId: project._id,
    date: String(e.date || '').trim().slice(0, 40) || (hasContent ? '章节内' : '（据摘要）'),
    title: String(e.title).trim().slice(0, 60),
    place: String(e.place || '').trim().slice(0, 40),
    characters: Array.isArray(e.characters)
      ? e.characters.join(', ').slice(0, 120)
      : String(e.characters || '').trim().slice(0, 120),
    chapterId: ch.id,
    content: String(e.content || '').trim().slice(0, 500),
    source,
    sourceHash: hash,
  }));
  const inserted = await Timeline.insertMany(docs);
  return { chapterId: ch.id, title: ch.title, status: 'synced', created: inserted.length, events: inserted.map((d) => d.toJSON()), usage: out.usage };
}

aiProjectRouter.post(
  '/timeline/sync',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const data = await loadProjectData(p._id);
    let targets = data.chapters;
    if (body.chapterId) {
      targets = targets.filter((c) => c.id === String(body.chapterId));
      if (!targets.length) throw new HttpError(404, '章节不存在');
    }
    const valid = targets.filter((c) => (c.content || '').trim() || (c.summary || '').trim());
    if (!valid.length) throw new HttpError(400, '所选章节既没有正文也没有摘要，无法同步时间线');
    const charNames = data.characters
      .map((c) => c.name)
      .filter(Boolean)
      .slice(0, 60)
      .join('、');

    // 并发 3 的小池子
    const results = [];
    let cursor = 0;
    async function worker() {
      while (cursor < valid.length) {
        const ch = valid[cursor++];
        try {
          results.push(await syncOneChapter(p, ch, charNames));
        } catch (e) {
          results.push({ chapterId: ch.id, title: ch.title, status: 'error', error: (e && e.message) || String(e), created: 0, events: [] });
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);

    const okList = results.filter((r) => r.status === 'synced');
    const skipped = results.filter((r) => r.status === 'skipped').length;
    const empty = results.filter((r) => r.status === 'empty').map((r) => r.title);
    const errors = results.filter((r) => r.status === 'error').map((r) => `${r.title}：${r.error}`);
    const totalTok = results.reduce((s, r) => s + ((r.usage && (r.usage.total_tokens || 0)) || 0), 0);
    const orderOf = new Map(data.chapters.map((c, i) => [c.id, i]));
    const events = results
      .filter((r) => r.events && r.events.length)
      .flatMap((r) => r.events)
      .sort((a, b) => (orderOf.get(a.chapterId) ?? 999) - (orderOf.get(b.chapterId) ?? 999));

    res.json({
      ok: true,
      chaptersTotal: valid.length,
      chaptersSynced: okList.length,
      chaptersSkipped: skipped,
      chaptersEmpty: empty,
      created: okList.reduce((s, r) => s + r.created, 0),
      events,
      errors,
      usage: { total_tokens: totalTok },
    });
  })
);

/* ================================================================
 * 章节统一同步（写完一章后一键 / 定稿自动）
 *   POST /api/projects/:pid/ai/chapter-sync  body: { chapterId, force? }
 *   - 一次性分析本章正文（无正文用摘要），把新剧情 / 人物同步回库：
 *     1) 新增人物 → 人物库（按 name 去重，不覆盖已有）
 *     2) 已有人物状态变化（死亡 / 离场 / 身份补充）→ 更新人物库
 *     3) 故事事件 → 时间线（正文/摘要 hash 未变则跳过，省 token）
 *     4) 本章摘要（反映实际写成的剧情）→ 更新章节「本章摘要 / 细纲」
 *     5) 剧情对大纲/后续章节的影响提示 → 记忆库（剧情决策）
 * ================================================================ */
aiProjectRouter.post(
  '/ai/chapter-sync',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const data = await loadProjectData(p._id);
    const ch = data.chapters.find((c) => c.id === String(body.chapterId || ''));
    if (!ch) throw new HttpError(404, '章节不存在');

    const hasContent = !!(ch.content || '').trim();
    const srcText = hasContent ? String(ch.content) : String(ch.summary || '');
    if (!srcText.trim()) throw new HttpError(400, '本章还没有正文或摘要，无法同步');
    const source = hasContent ? '正文' : '摘要';
    const hash = sha1Short(source + '|' + srcText);

    const existingTl = await Timeline.find({ projectId: p._id, chapterId: ch.id, source: { $in: ['正文', '摘要'] } });
    const tlSynced = existingTl.length > 0 && existingTl.every((t) => t.sourceHash === hash);
    if (tlSynced && body.force !== true) {
      return res.json({
        ok: true,
        skipped: true,
        chapterId: ch.id,
        title: ch.title,
        newCharacters: [],
        characterUpdates: [],
        timeline: { created: 0, status: 'skipped', events: [] },
        summaryUpdated: false,
        summary: '',
        outlineImpact: '',
        memory: null,
        usage: null,
        model: '',
      });
    }

    const existingChars = data.characters;
    const charList = existingChars
      .map((c) => `${c.name}${c.alias ? '（' + c.alias + '）' : ''}｜${c.role || ''}｜${c.camp || ''}｜${c.status}`)
      .join('\n');

    const clipped = srcText.length > 8000 ? srcText.slice(0, 8000) : srcText;
    const oldSummary = String(ch.summary || '').trim();

    const system =
      `你是长篇历史小说《${p.title}》的设定与大纲同步编辑。` +
      (p.era ? '时代：' + p.era + '。' : '') +
      '你的任务：读完本章正文，把新出现的剧情与人物整理成可写回数据库的结构化结果。铁律：' +
      '只写正文里真实发生或明确交代的事，不推断后续、不编造；' +
      '新增人物只列本章首次出现、且不在「已有人物名单」里的人；' +
      '人物状态变化只列名单里确有、且本章发生了明确状态变化（如死亡、离场、身份改变）的人，name 必须与名单完全一致；' +
      '只输出 JSON，不要解释。';

    const prompt =
      `【章节】${ch.title}\n` +
      `【本章正文】\n<<<正文开始>>>\n${clipped}\n<<<正文结束>>>\n\n` +
      (oldSummary ? `【本章现有摘要（仅供参考，可覆盖）】\n${oldSummary}\n\n` : '') +
      `【已有人物名单（新增人物必须不在此列；状态变化必须用这里的精确名字）】\n${charList || '（空）'}\n\n` +
      '请输出一个 JSON 对象（字段如下）：\n' +
      '{"newCharacters":[{"name":"姓名","alias":"字号/别称(可空)","role":"身份/职业","camp":"阵营/归属","status":"在场","age":"年龄(数字或空)","appearance":"外貌/标志物(1句)","personality":"性格(1句)","relations":"人物关系(1句)","firstChapter":"首次出场(如 第3章 遗物)","tags":"标签(逗号分隔)","notes":"作者备注(剧情用途,1句)"}],' +
      '"characterUpdates":[{"name":"名单里的精确名字","status":"死亡|离场|在场(发生了状态变化才填)","role":"新身份(可选,可空)","relations":"新增关系(可选,可空)","notes":"状态变化备注(可选,可空)"}],' +
      '"events":[{"date":"故事内时间(如 天启二年 六月;未提及留空串)","title":"事件标题(12-24字)","place":"地点(可空)","characters":"涉及人物(逗号分隔)","content":"一句话事件描述(30-80字)"}],' +
      '"summary":"本章摘要(150-250字,反映本章实际写成的剧情:开场场景、核心事件与转折、收束,便于 AI 据此续写下一章)",' +
      '"outlineImpact":"本章剧情对总纲/后续章节的影响提示(30-80字,如 某人已死亡后续需调整、某伏笔已部分揭示;没有可写 无)"}\n' +
      '要求：newCharacters 只列本章首次出场的新人物（若没有给空数组 []）；characterUpdates 只列有明确状态变化的（若没有给空数组 []）；events 提取 1-3 条最重要的故事事件（若只有氛围没有明确事件可只给 1 条）；summary 必须完整、能撑起续写；只输出 JSON。';

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      temperature: 0.35,
      maxTokens: 3000,
      json: true,
      timeoutMs: 180000,
    });
    const obj = parseJsonLoose(out.content);
    if (!obj || typeof obj !== 'object') throw new HttpError(502, 'AI 返回格式无法解析，请重试');

    // 1) 新增人物（按 name 去重）
    const insertedNames = [];
    const newChars = (Array.isArray(obj.newCharacters) ? obj.newCharacters : []).filter((x) => x && String(x.name || '').trim());
    for (const nc of newChars) {
      const name = String(nc.name).trim().slice(0, 40);
      if (!name) continue;
      if (existingChars.some((c) => c.name === name)) continue;
      const doc = await Character.create({
        projectId: p._id,
        name,
        alias: String(nc.alias || '').trim().slice(0, 40),
        role: String(nc.role || '').trim().slice(0, 80),
        camp: String(nc.camp || '').trim().slice(0, 80),
        status: ['在场', '离场', '死亡'].includes(nc.status) ? nc.status : '在场',
        age: String(nc.age || '').trim().slice(0, 12),
        appearance: String(nc.appearance || '').trim().slice(0, 200),
        personality: String(nc.personality || '').trim().slice(0, 200),
        relations: String(nc.relations || '').trim().slice(0, 200),
        firstChapter: String(nc.firstChapter || '').trim().slice(0, 60),
        tags: String(Array.isArray(nc.tags) ? nc.tags.join(', ') : nc.tags || '').trim().slice(0, 120),
        notes: String(nc.notes || '').trim().slice(0, 200),
      });
      insertedNames.push(doc.name);
    }

    // 2) 已有人物状态变化
    const charUpdates = [];
    for (const cu of (Array.isArray(obj.characterUpdates) ? obj.characterUpdates : [])) {
      const name = String((cu && cu.name) || '').trim();
      if (!name) continue;
      const target = existingChars.find((c) => c.name === name);
      if (!target) continue;
      const patch = {};
      if (['在场', '离场', '死亡'].includes(cu.status)) patch.status = cu.status;
      if (cu.role && String(cu.role).trim()) patch.role = String(cu.role).trim().slice(0, 80);
      if (cu.relations && String(cu.relations).trim()) patch.relations = String(cu.relations).trim().slice(0, 200);
      if (cu.notes && String(cu.notes).trim()) patch.notes = String(cu.notes).trim().slice(0, 200);
      if (Object.keys(patch).length) {
        await Character.updateOne({ _id: target.id, projectId: p._id }, { $set: patch });
        charUpdates.push({ name, ...patch });
      }
    }

    // 3) 时间线（正文未变化时跳过，避免重复）
    let tlResult = { created: 0, status: 'skipped', events: [] };
    if (!tlSynced) {
      const evs = (Array.isArray(obj.events) ? obj.events : []).filter((e) => e && String(e.title || '').trim()).slice(0, 4);
      if (evs.length) {
        await Timeline.deleteMany({ projectId: p._id, chapterId: ch.id, source: { $in: ['正文', '摘要'] } });
        const docs = evs.map((e) => ({
          projectId: p._id,
          date: String(e.date || '').trim().slice(0, 40) || (hasContent ? '章节内' : '（据摘要）'),
          title: String(e.title).trim().slice(0, 60),
          place: String(e.place || '').trim().slice(0, 40),
          characters: Array.isArray(e.characters)
            ? e.characters.join(', ').slice(0, 120)
            : String(e.characters || '').trim().slice(0, 120),
          chapterId: ch.id,
          content: String(e.content || '').trim().slice(0, 500),
          source,
          sourceHash: hash,
        }));
        const insertedTl = await Timeline.insertMany(docs);
        tlResult = { created: insertedTl.length, status: 'synced', events: insertedTl.map((d) => d.toJSON()) };
      }
    }

    // 4) 本章摘要（更新为实际写成的剧情，作为「大纲/细纲」）
    let summaryUpdated = false;
    const newSummary = String(obj.summary || '').trim();
    if (newSummary && newSummary !== oldSummary) {
      await Chapter.updateOne({ _id: ch.id, projectId: p._id }, { $set: { summary: newSummary } });
      summaryUpdated = true;
    }

    // 5) 剧情影响提示 → 记忆库（剧情决策）
    const outlineImpact = String(obj.outlineImpact || '').trim();
    let memDoc = null;
    if (outlineImpact && outlineImpact !== '无') {
      const mem = await Memory.create({
        projectId: p._id,
        type: '剧情决策',
        date: dateStr(),
        title: `${ch.title} · 同步`,
        content: outlineImpact.slice(0, 500),
        tags: '自动同步',
      });
      memDoc = { id: mem.id, title: mem.title };
    }

    res.json({
      ok: true,
      skipped: false,
      chapterId: ch.id,
      title: ch.title,
      newCharacters: insertedNames,
      characterUpdates: charUpdates,
      timeline: tlResult,
      summaryUpdated,
      summary: newSummary,
      outlineImpact,
      memory: memDoc,
      usage: out.usage,
      model: out.model,
    });
  })
);

/* ================================================================
 * 资料库「根据简介完善（查史实）」
 *   POST /api/projects/:pid/ai/library-enrich  body: { title, brief?, category? }
 *   - 用资料标题（+简介）检索中文维基百科（真实史料），再取项目资料库/世界观里的相关片段
 *   - DeepSeek 只依据参考资料 + 公认史实完善：分类 / 来源 / 标签 / 内容摘录 / 作者备注 / 链接
 * ================================================================ */
const WIKI_UA = 'NovelWorkbench/1.0 (local novel-research helper)';
const ENRICH_CATS = ['史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '其他'];

let _wikiLastAt = 0;
const _wikiCache = new Map(); // url -> { at, data }
const WIKI_CACHE_TTL = 10 * 60 * 1000;

// 维基 API 匿名调用有频率限制：请求间隔 ≥ 900ms；限流/非 JSON/超时自动退避重试（最多 3 次尝试）；成功结果缓存 10 分钟
async function fetchWikiJson(url, timeoutMs = 9000, retry = 2) {
  const cached = _wikiCache.get(url);
  if (cached && Date.now() - cached.at < WIKI_CACHE_TTL) return cached.data;
  for (let attempt = 0; attempt <= retry; attempt++) {
    const gap = 900 - (Date.now() - _wikiLastAt);
    if (gap > 0) await new Promise((r) => setTimeout(r, gap));
    _wikiLastAt = Date.now();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': WIKI_UA } });
      if (r.ok) {
        const txt = await r.text();
        try {
          const data = JSON.parse(txt);
          _wikiCache.set(url, { at: Date.now(), data });
          return data;
        } catch (e) {
          /* 非 JSON：多为 "You are making too many requests" 限流提示，稍后重试 */
        }
      } else if (!(r.status === 429 || r.status === 403 || r.status >= 500)) {
        return null; // 404 等：重试无意义
      }
    } catch (e) {
      /* 超时 / 网络错误 */
    }
    if (attempt < retry) await new Promise((r) => setTimeout(r, 2400));
  }
  return null;
}

// 中文维基百科检索：取最相关的一条页面摘要（标题用搜索返回的简体变体，正文 explaintext 也带 variant=zh-cn）
async function fetchWikiRefs(kw) {
  const searchUrl =
    'https://zh.wikipedia.org/w/api.php?action=query&format=json&list=search&srlimit=2&utf8=1&variant=zh-cn&srsearch=' +
    encodeURIComponent(kw);
  const sj = await fetchWikiJson(searchUrl);
  const hits = (sj && sj.query && sj.query.search) || [];
  for (const h of hits.slice(0, 2)) {
    const t = h && h.title;
    if (!t) continue;
    const extUrl =
      'https://zh.wikipedia.org/w/api.php?action=query&format=json&prop=extracts&explaintext=1&redirects=1&utf8=1&variant=zh-cn&titles=' +
      encodeURIComponent(t);
    const ej = await fetchWikiJson(extUrl);
    const pages = ej && ej.query && ej.query.pages ? Object.values(ej.query.pages) : [];
    const page = pages[0];
    if (page && page.extract && String(page.extract).trim().length >= 60) {
      const cleanTitle = String(t || page.title || ''); // 搜索返回的标题（简体优先）
      return [
        {
          title: cleanTitle,
          url: 'https://zh.wikipedia.org/wiki/' + encodeURIComponent(String(page.title || cleanTitle)),
          extract: String(page.extract).replace(/\n{3,}/g, '\n\n').trim().slice(0, 2400),
        },
      ];
    }
  }
  // action API 不可用（限流 / 网络错误）时，改用维基 REST 通道再试一次
  return fetchWikiRestRefs(kw);
}

// 维基 REST API 备用通道：/w/rest.php/v1/search/page 搜索 + /api/rest_v1/page/summary 取摘要
async function fetchWikiRestRefs(kw) {
  try {
    const r = await fetch('https://zh.wikipedia.org/w/rest.php/v1/search/page?q=' + encodeURIComponent(kw) + '&limit=2', {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': WIKI_UA },
    });
    if (!r.ok) return [];
    const j = await r.json();
    const pages = (j && j.pages) || [];
    for (const p of pages.slice(0, 2)) {
      const key = p.key || p.title;
      if (!key) continue;
      try {
        const sr = await fetch('https://zh.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(key) + '?redirect=true', {
          signal: AbortSignal.timeout(8000),
          headers: { 'User-Agent': WIKI_UA },
        });
        if (!sr.ok) continue;
        const sj = await sr.json();
        if (sj && sj.extract && String(sj.extract).trim().length >= 60) {
          const url =
            (sj.content_urls && sj.content_urls.desktop && sj.content_urls.desktop.page) ||
            'https://zh.wikipedia.org/wiki/' + encodeURIComponent(key);
          return [
            {
              title: String(p.title || sj.title || key),
              url,
              extract: String(sj.extract).replace(/\n{3,}/g, '\n\n').trim().slice(0, 2400),
            },
          ];
        }
      } catch (e) {
        /* 试下一条 */
      }
    }
  } catch (e) {
    /* REST 也不可用：返回空，由上层降级 */
  }
  return [];
}

function localSnippets(data, text) {
  const terms = String(text || '')
    .split(/[\s,，、·:：;；/\\|()（）「」“”"'《》]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const uniq = [...new Set(terms)].slice(0, 4);
  if (!uniq.length) return [];
  const hay = [];
  (data.library || []).forEach((l) =>
    hay.push({ src: '资料库·' + l.title, text: String(l.excerpt || '') + (l.note ? '\n' + l.note : '') })
  );
  (data.settings || []).forEach((s) => hay.push({ src: '世界观·' + s.title, text: String(s.content || '') }));
  const out = [];
  for (const item of hay) {
    for (const term of uniq) {
      const idx = item.text.indexOf(term);
      if (idx >= 0) {
        const from = Math.max(0, idx - 60);
        const snip = item.text.slice(from, idx + 200).replace(/\s+/g, ' ').trim();
        out.push({ src: item.src, snippet: snip });
        break;
      }
    }
    if (out.length >= 3) break;
  }
  return out;
}

aiProjectRouter.post(
  '/ai/library-enrich',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const title = String(body.title || '').trim().slice(0, 60);
    if (!title) throw new HttpError(400, '请先填「资料标题」或关键词（如：月港、隆庆开关、郑芝龙），AI 会按它检索真实史料并完善');
    const brief = String(body.brief || '').trim().slice(0, 1000);
    const hintCat = ENRICH_CATS.includes(body.category) ? body.category : '';

    // 1) 外部真实史料：中文维基百科（标题搜不到时再用简介开头试一次）
    let refs = await fetchWikiRefs(title);
    if (!refs.length && brief) refs = await fetchWikiRefs(brief.slice(0, 24));

    // 2) 项目内已有资料 / 世界观相关片段
    const data = await loadProjectData(p._id);
    const locals = localSnippets(data, title + ' ' + brief.slice(0, 60));

    const refBlock = refs.length
      ? refs.map((r, i) => `【参考${i + 1}】${r.title}（${r.url}）\n${r.extract}`).join('\n\n')
      : '（未检索到外部百科资料：请只依据公认史实撰写，无法确认的细节一律标注「（待核）」；严禁编造史籍名、卷数、页码与数据）';
    const localBlock = locals.length ? locals.map((l) => `【${l.src}】${l.snippet}`).join('\n') : '（无）';

    const system =
      `你是历史小说《${p.title}》的资料考据助理，负责把作者给的一条简短线索完善成完整、可考的资料条目。` +
      '铁律：只依据下方「参考资料」与公认史实撰写；严禁编造文献名、卷数、页码、年份与数字；参考资料之间若有出入以参考资料为准并注明；无法确认的细节写「（待核）」；不要写与资料无关的抒情。只输出 JSON。';
    const user =
      `【作者输入】\n资料标题 / 主题：${title}\n作者已写的简介 / 草稿（可能为空）：${brief || '（空）'}\n` +
      (hintCat ? `作者预选分类：${hintCat}\n` : '') +
      `\n【外部检索到的参考资料（真实来源，优先引用，可用「据参考1/2」标注）】\n${refBlock}\n\n` +
      `【本项目已有资料 / 设定（用于对齐小说口径，可参考引用）】\n${localBlock}\n\n` +
      '请输出一个 JSON 对象（字段如下）：\n' +
      '{"title":"资料标题（简洁规范，20 字以内）",' +
      '"category":"分类（只能从：史实·海战、史实·人物、史实·制度、史实·金融、考据·勋贵、其他 中选一个）",' +
      '"source":"来源（真实出处：《明史·XX》等史籍；引自参考资料写「中文维基百科·条目名」；多个用 / 分隔；没有可靠来源就留空，不要编造）",' +
      '"tags":"标签（3—6 个，逗号分隔）",' +
      '"excerpt":"内容摘录（220—420 字）：先列「史实要点」2—4 条（时间、地点、人物、经过、影响；参考资料里有明确年份的请写出，如“隆庆元年（1567）”，没有就不写并标「（年份待核）」），可再写 1 句「对本书的用处」（贴合晚明海商 / 天启二年背景）；关键信息后用括号标注来源（如（据参考1）或（《明史·和兰传》）），不确定处写（待核）",' +
      '"note":"作者备注（20—60 字）：可用于哪类剧情 / 章节，或最需要核对的考据点",' +
      '"url":"参考资料有链接就填参考1的链接，否则留空"}';

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.4,
      maxTokens: 1500,
      json: true,
    });
    const obj = parseJsonLoose(out.content);
    if (!obj || typeof obj !== 'object') throw new HttpError(502, 'AI 返回格式无法解析，请重试');

    const fields = {
      title: String(obj.title || title).trim().slice(0, 80) || title,
      category: ENRICH_CATS.includes(obj.category) ? obj.category : hintCat || '其他',
      source: String(obj.source || '').trim().slice(0, 160),
      tags: String(Array.isArray(obj.tags) ? obj.tags.join(', ') : obj.tags || '').trim().slice(0, 120),
      excerpt: String(obj.excerpt || '').trim().slice(0, 1500),
      note: String(obj.note || '').trim().slice(0, 300),
      url: String(obj.url || '').trim().slice(0, 300),
    };
    if (!refs.length && !fields.source) fields.source = '据公认史实整理（未检索到外部资料，请核对）';
    if (!fields.excerpt) throw new HttpError(502, 'AI 没有返回有效的资料内容，请重试');

    res.json({
      ok: true,
      fields,
      refs: refs.map((r) => ({ title: r.title, url: r.url })),
      localRefs: locals.map((l) => l.src),
      usage: out.usage,
      model: out.model,
    });
  })
);

/* ================================================================
 * 大纲页面 AI 辅助（全库串联）
 *   POST /api/projects/:pid/ai/outline
 *   body: {
 *     mode: 'diagnose' | 'refineChapter' | 'nextChapters' | 'volumeBreakdown' | 'assistEdit',
 *     chapterNo?, chapterTitle?, chapterDetail?,
 *     volumeIndex?, volumeTitle?, volumeText?,
 *     count?, instruction?, withLibrary?
 *   }
 * ================================================================ */
const OUTLINE_MODES = ['diagnose', 'refineChapter', 'nextChapters', 'volumeBreakdown', 'assistEdit'];

aiProjectRouter.post(
  '/ai/outline',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const mode = OUTLINE_MODES.includes(body.mode) ? body.mode : 'diagnose';
    const instruction = String(body.instruction || '').trim();

    const data = await loadProjectData(p._id);
    const mods = { ...DEFAULT_MODS, chapterBody: false, library: body.withLibrary !== false };
    const ctx = buildContextText(p.toJSON(), data, { chapterId: '', mods });
    const sources = summarizeSources(data, mods);
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## 全库资料与长期记忆（上下文包，约 ${countWords(ctx)} 字）\n${ctx}`;

    let userPrompt = '';
    let temperature = 0.65;
    let maxTokens = 2600;
    let wantJson = false;

    if (mode === 'diagnose') {
      userPrompt =
        '【任务：全书总纲深度诊断与优化建议】\n' +
        '请站在起点 + 番茄双平台历史类头部编辑视角，严格对照全库资料（总纲、首卷 30 章细纲、人物库、世界观、史实与故事时间线、伏笔台、记忆库），输出一份犀利、可落地的诊断报告（600—950 字）：\n' +
        '一、核心优势（2—3 条：本大纲最抓人的钩子、结构与历史质感）\n' +
        '二、双平台留存与节奏风险（重点检查前 10 章及第 11—30 章：有没有过长憋屈、推进偏慢或爽点密度不足的地方，给具体微调建议）\n' +
        '三、史实、时间线、人物与伏笔隐患（逐一对照数据库核查有没有冲突、出场过早或铺垫不足的节点）\n' +
        '四、最值得立刻补强的 3 个高价值改动（给出具体改哪一卷/哪一章、怎么改）\n' +
        (instruction ? `\n作者重点关切：${instruction}` : '');
      temperature = 0.45;
      maxTokens = 2200;
    } else if (mode === 'refineChapter') {
      const chNo = Number(body.chapterNo) || 0;
      const chTitle = String(body.chapterTitle || '').trim();
      const chDetail = String(body.chapterDetail || '').trim();
      wantJson = true;
      userPrompt =
        `【任务：优化并完善「第${chNo || '?'}章 ${chTitle}」分章细纲】\n` +
        `当前总纲细纲：\n${chDetail || '（空）'}\n` +
        (instruction ? `\n作者修改要求（最高优先级）：${instruction}\n` : '') +
        '\n请严格对照全库总纲、人物库、世界观、史实年表、上下章边界与伏笔台，按“能稳稳撑起 2500—3000 字正文、去 AI 味、自然过渡、不强行留钩子”的标准优化本章细纲。\n' +
        '只返回一个 JSON 对象：\n' +
        '{"analysis":"诊断与优化要点（120—220 字，说明补强了哪处阻力、细节或人情锚点，以及引用了哪些全库设定）",' +
        '"outlineText":"规范分章细纲（适合直接对照查看或贴回总纲，含 功能 / 情节 / 人情锚点 / 爽点或痛点 / 自然收束 五项，共 260—420 字）",' +
        '"summaryDraft":"可直接写入写作台「本章摘要」的精炼版细纲（180—300 字，交代四段场景推进、核心细节、人物与伏笔边界，便于 AI 按此生成 2500—3000 字正文）"}';
      temperature = 0.6;
      maxTokens = 2000;
    } else if (mode === 'nextChapters') {
      const count = Math.min(5, Math.max(1, Number(body.count) || 3));
      const existingNos = data.chapters
        .map((c) => {
          const m = String(c.title || '').match(/^第\s*(\d+)\s*章/);
          return m ? Number(m[1]) : 0;
        })
        .filter((n) => n > 0);
      const startNo = Math.max(30, ...existingNos) + 1;
      const lastChapters = data.chapters
        .slice(-5)
        .map((c) => `- ${c.title}：${c.summary || '（无摘要）'}`)
        .join('\n');
      wantJson = true;
      userPrompt =
        `【任务：续推接下来的 ${count} 章分章细纲（第 ${startNo} 章 — 第 ${startNo + count - 1} 章）】\n` +
        `当前已有末尾章节：\n${lastChapters || '（无）'}\n` +
        (instruction ? `\n作者方向要求：${instruction}\n` : '') +
        '\n请严格承接总纲分卷规划（如卷一海上/澎湖/苦力营阶段）与末尾章节，严守全库人物、时间线与伏笔状态，不要乱造重要新人物，每章细纲要足以撑起 2500—3000 字正文。\n' +
        '只返回一个 JSON 对象：\n' +
        '{"overview":"这几章的整体节奏衔接说明（80—150 字）",' +
        `"chapters":[{"no":${startNo},"title":"第${startNo}章 章节名（2—6字精炼标题）","summary":"本章细纲摘要（180—280 字：含开场场景、核心事件与阻力、转折、自然收束）","notes":"涉及人物、地点、物价/史实或伏笔提示（40—80 字）"}]}`;
      temperature = 0.7;
      maxTokens = 2600;
    } else if (mode === 'volumeBreakdown') {
      const vTitle = String(body.volumeTitle || '').trim();
      const vText = String(body.volumeText || '').trim().slice(0, 6000);
      userPrompt =
        `【任务：深度拆解分卷大纲 · ${vTitle || '当前卷'}】\n` +
        (vText ? `本卷现有总纲内容：\n${vText}\n\n` : '') +
        (instruction ? `作者重点要求：${instruction}\n\n` : '') +
        '请结合全库资料（总纲、历史人物使用表、史实年表、世界观、伏笔台与代价设计），为本卷输出一份可直接落地执行的【分卷施工拆解】（800—1200 字）：\n' +
        '一、阶段节奏划分（将本卷拆成 4—6 个清晰小阶段，标明起止章区间、核心目标、代表性冲突与情绪基调）\n' +
        '二、核心做局 / 海战 / 权谋名场面（列出 3—4 个必写高潮，交代明代真实操作细节与阻力，拒绝一句话搞垮对手）\n' +
        '三、历史人物与配角群像调度（严守生卒年与任职时间窗，标明谁在何时制造什么难题）\n' +
        '四、本卷伏笔埋设、回收与「赢了但输了」代价落点';
      temperature = 0.65;
      maxTokens = 2800;
    } else {
      // assistEdit
      userPrompt =
        '【任务：大纲原文编辑助手】\n' +
        `作者要求：${instruction || '请结合全库总纲，拟写一段可直接补充进大纲的规范条目。'}\n\n` +
        '请严格遵守全库设定与大纲现有编号格式（如「第X编」「X.Y 标题」「第N章 标题」「功能：/ 情节：/ 人情锚点：/ 钩子：」），直接输出可复制粘贴进大纲原文的规范纯文本（不要 Markdown 代码块、不要多余寒暄）。';
      temperature = 0.65;
      maxTokens = 2400;
    }

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
      temperature,
      maxTokens,
      json: wantJson,
      timeoutMs: 180000,
    });

    if (wantJson) {
      const obj = parseJsonLoose(out.content);
      if (!obj || typeof obj !== 'object') throw new HttpError(502, 'AI 返回格式解析失败，请重试');
      return res.json({
        ok: true,
        mode,
        data: obj,
        usage: out.usage,
        model: out.model,
        contextWords: countWords(ctx),
        sources,
      });
    }

    res.json({
      ok: true,
      mode,
      content: out.content,
      usage: out.usage,
      model: out.model,
      contextWords: countWords(ctx),
      sources,
    });
  })
);
