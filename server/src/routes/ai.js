import { Router } from 'express';
import crypto from 'node:crypto';
import { Chapter, Timeline, Character, Memory } from '../models.js';
import { aiStatus, chat, aiModels } from '../services/ai.js';
import { loadProjectData } from '../services/data.js';
import { buildContextText, buildWriteContext, parseMods, DEFAULT_MODS, summarizeSources } from '../services/context.js';
import {
  runDeterministicLint,
  buildSceneBridge,
  formatSceneBridge,
  reviewChapterDraft,
  repairDraft,
  extractStateSnapshot,
} from '../services/qualityGate.js';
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
    '1. 必须严格串联并遵守下方上下文里的全部资料（本章细纲与写作思路、上一章结尾、出场人物卡、相关设定与伏笔、史实与故事时间线、写作约定）。\n' +
    '2. 人物姓名、字号、年龄、身份、阵营、关系、出场状态（在场/离场/死亡）及历史人物生卒区间必须严格以数据库为准：禁止凭空捏造重要新人物，禁止让离场/死亡人物未经安排直接出场，禁止篡改既有设定。\n' +
    '3. 历史年份、事件、官职、地理、物价兵力、金融制度与海商规则必须严格对照世界观、史实时间线与资料库，不混用清代官职/称谓，不出现夸张数据。\n' +
    '4. 剧情必须严密承接上一章与大纲细纲，不要越过下一章预定的主线节点；伏笔台里未到回收章节的伏笔绝不提前揭晓，已回收伏笔不重复触发。\n' +
    '5. 仅对资料未细化的日常微末动作、器物氛围做不冲突的自然补白；绝不编造核心设定、历史年份或关键人物关系。\n' +
    '【可读性与对白第一铁律（高于一切花哨技巧）】\n' +
    '6. **先写顺、再写美**：因果链必须清楚（上一件事为什么引起下一件事），绝不跳跃、不瞬移、不自相矛盾；写到时间、地点、钱数、物品在谁手里、“谁知道什么”，必须前后严丝合缝。\n' +
    '7. **对白必须说人话、能接茬**：上一句在问什么/逼什么/藏什么，下一句必须直接接住、顶回、讨价还价或显露出有意回避——读者一眼就能听懂！**严禁**为了显得“古风/克制/留白”而写成答非所问、玄虚装深沉的哑谜句子（禁止“谈生意先聊半天天气”或“椽子没账”式无头无尾对白）。人物口吻通过身份、算盘和用词自然区分，不靠晦涩腔调。\n' +
    '8. **严禁 AI 套话与凑字数流水账**：禁止“深吸一口气”“眼神一凛”“嘴角勾起一抹冷笑”“空气仿佛凝固”“难以言喻”“一切才刚刚开始”；心理描写点到为止（一般 ≤3 行），多用动作和对话；不写无冲突的环境/动作过程流水账。不使用现代商业/互联网词（公司/股权/CEO/报表/现金流/KPI 等换成字号、股分、财副、账册、头寸、考成）。\n' +
    '9. **每场有变化、结尾落得准**：每场戏都要让信息、钱、关系、危险或时间至少变一样；全章收尾落在本章细纲写明的落点（具体动作/一句话/变故）上，不喊口号、不总结升华。\n' +
    '10. 文风底色：借鉴柯山梦《晚明》的写实扎实与贼道三痴的生活质感，情绪过渡自然渐进。'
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

    const withLib = body.withLibrary === true;
    const extra = String(body.instruction || '').trim();
    const prevDoc = await Chapter.findOne({
      projectId: p._id,
      $or: [{ order: { $lt: chDoc.order } }, { order: chDoc.order, createdAt: { $lt: chDoc.createdAt } }],
    })
      .select('title summary content')
      .sort({ order: -1, createdAt: -1 });
    const prevSig = prevDoc ? String(prevDoc.content || '').slice(-300) + '|' + String(prevDoc.summary || '') : '';
    const planHash = sha1Short(`p2|${chDoc.title}|${chDoc.summary || ''}|${prevSig}|${withLib ? 'full' : 'compact'}`);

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

    // 默认用紧凑「章节写作包」（本细纲 + 上章结尾 + 出场人物 + 相关设定）；仅显式 withLibrary=true 才带全库原文
    const ctx = withLib
      ? buildContextText(p.toJSON(), data, { chapterId, mods })
      : buildWriteContext(p.toJSON(), data, { chapterId, extraText: extra });
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    const existingBody = String(chDoc.content || '').trim();
    const taskBlock =
      `【任务：制定本章「分场写作思路」（导演调度表，不是字数分配表）】\n` +
      `当前章节：${chDoc.title}（第 ${chIdx + 1} / ${chapters.length} 章，当前已写 ${countWords(existingBody)} 字）\n` +
      `本章细纲：\n${chDoc.summary || '（暂无细纲，请依据上一章结尾与下一章边界拟定）'}\n` +
      (existingBody
        ? `\n本章已有草稿节选（思路要说明怎么改，不要照抄草稿）：\n<<<已有草稿>>>\n${existingBody.slice(0, 1200)}\n<<<结束>>>\n`
        : '') +
      (extra ? `\n作者特别要求（必须体现进思路）：\n${extra}\n` : '') +
      `\n请严格依据「章节写作包」里的本章细纲、上一章结尾原文、出场人物卡与相关设定，输出一份可直接照着写 2500—3000 字正文的【分场写作思路】（600—900 字，纯文本；不要逐字复述细纲原文，不要添加细纲与写作包里没有的关键物件/设定作为转折）：\n` +
      `一、本章硬事实（逐条列死，3—5 条，每条一句话）：时间/地点、钱数与换算、期限、关键人物状态与“谁知道什么”、本章结束时局面必须变成什么样。数字只准照抄细纲与写作包，细纲没有的不准新造。\n` +
      `二、分场（3—4 场；每场都要让局面发生变化，禁止按字数切段）：\n` +
      `  第1场｜地点·时间：……\n` +
      `    · 当场目标（谁想要什么，具体到动作/一句话）：……\n` +
      `    · 阻力（谁/什么拦着，为什么不能轻易拿到）：……\n` +
      `    · 转折（局面怎么变：信息/钱/关系/危险/时间至少变一样）：……\n` +
      `    · 收尾落点（这场结束时的新问题或代价）：……\n` +
      `    · 对白要点（谁对谁说；他真正想藏/想套什么；哪一句是潜台词）：……\n` +
      `  （第2、3、4场同格式）\n` +
      `三、全章收尾：必须落在本章细纲写明的「钩子」上——写出具体收束画面（谁、在哪、刚发生什么、最后一句或最后一个动作），不许改成温吞的风景或总结。\n` +
      `四、避坑（最多 3 条）：本章最容易写错数字/写反衔接/写平/让角色打哑谜的地方。\n` +
      `直接输出上述四部分纯文本，不要客套话，不要 markdown 标题符号。`;

    const ctxLabel = withLib ? '全库资料与长期记忆（全量上下文）' : '章节写作包（仅本章所需）';
    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## ${ctxLabel}（约 ${countWords(ctx)} 字）\n${ctx}`;
    const out = await chat({
      model: aiModels().plan,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: taskBlock },
      ],
      temperature: 0.25,
      maxTokens: 2800,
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

    // 1) 上下文包：fromSummary / continue / polish 默认用紧凑「章节写作包」（本章细纲 + 上章结尾原文 + 出场人物卡 + 相关设定/伏笔/时间线，约数千字）；
    //    只有显式 withLibrary=true（或 check/free 任务）才附带全库原文——避免把 6.7 万字总纲灌进每次写作调用、把关键约束稀释到 8 万 token 里。
    const rawMods = Array.isArray(body.mods) ? body.mods.join(',') : body.mods;
    const mods = rawMods ? parseMods(rawMods) : { ...DEFAULT_MODS };
    mods.chapterBody = false;
    if (body.withLibrary === false) mods.library = false;
    const useFull = body.withLibrary === true || body.fullContext === true || !['fromSummary', 'continue', 'polish'].includes(task);
    if (body.withLibrary === true) mods.library = true;
    const ctx = useFull
      ? buildContextText(p.toJSON(), data, { chapterId: ch ? ch.id : '', mods })
      : buildWriteContext(p.toJSON(), data, {
          chapterId: ch ? ch.id : '',
          extraText: [String(body.instruction || '').trim(), String(body.writingPlan !== undefined ? body.writingPlan : (ch && ch.writingPlan) || '').trim()].filter(Boolean).join('\n'),
        });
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

    // 2) 写作约定：初稿阶段只保留硬约束，避免与「说人话/直接接茬」冲突的“短、绕、谈天气”式指令干扰因果连贯
    const isPolish = task === 'polish';
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');
    const conventionNote = !isPolish && conventions
      ? '（注：初稿优先保证“因果清楚、对话直接接茬说人话、数字与状态一致”；下方约定里涉及“对话短/绕/留白/先谈天气”的风格要求留到润色阶段再精细打磨，切勿为此写出答非所问的哑谜对白。）\n\n'
      : '';

    // 3) 任务块
    let taskBlock = '';
    let temperature = 0.82;
    let maxTokens = 2400;

    if (task === 'continue') {
      const tail = content.length > 8000 ? content.slice(-8000) : content;
      taskBlock =
        `【任务：按写作思路续写当前章节（只写下一场，不要收全章）】\n章节：${ch ? ch.title : '（未指定）'}\n` +
        `下面附上本章已写正文${tail ? `（已写 ${countWords(content)} 字，以下为${content.length > 8000 ? '末尾' : '全文'}）` : '（本章尚未着笔——请严格依据本章细纲与写作思路开写）'}：\n` +
        `<<<正文开始>>>\n${tail || '（空）'}\n<<<正文结束>>>\n` +
        (ch && ch.summary ? `\n本章细纲：\n${ch.summary}\n` : '') +
        (writingPlan ? `\n本章写作思路（按此分场推进，已完成的部分勿重复）：\n${writingPlan}\n` : '') +
        `\n请${tail ? '紧接正文' : '从本章开头'}续写约 ${targetWords} 字（约一场戏）：\n` +
        `1. 这场要有一个当场目标、一个阻力、一次局面变化（信息/钱/关系/危险/时间至少变一样）；\n` +
        `2. 对白必须直接接茬、说人话、有意图，不打哑谜；主要人物口吻分得开；\n` +
        `3. 细节只用来制造压力、反差或人物味道，不写无冲突的动作流水账凑字；\n` +
        `4. 钱数、期限、时辰、谁知道什么必须和上文一致；\n` +
        `5. 不要复述细纲原句，不要写标题/序号/Markdown，不要总结全章，不要在非收尾处强行落钩子。\n` +
        `直接输出小说正文，段落之间空一行。` +
        (instruction ? `\n作者额外要求（最高优先级）：${instruction}` : '');
      temperature = 0.72;
      maxTokens = Math.min(8192, Math.max(2400, Math.round(targetWords * 2.2)));
    } else if (task === 'fromSummary') {
      const hasDraft = !!content.trim();
      const minWords = Math.max(2400, targetWords - 200);
      const maxWords = targetWords + 250;
      const draftBlock = hasDraft
        ? `\n本章当前已有正文草稿（共 ${countWords(content)} 字，请保留其中合理的桥段与细节，在此基础上自然衔接、扩充并完善成完整一章）：\n<<<已有草稿开始>>>\n${content.slice(0, 8000)}\n<<<已有草稿结束>>>\n`
        : '';
      taskBlock =
        `【任务：按本章细纲与写作思路写完整一章（硬性目标：${minWords}—${maxWords} 汉字）】\n` +
        `章节：${ch ? ch.title : '（未指定）'}\n` +
        `本章细纲：\n${(ch && ch.summary) || '（无细纲，请严格按章节写作包里的上一章结尾与下一章边界推进本章）'}\n` +
        (writingPlan ? `\n本章写作思路（严格按它的分场与收尾落点展开）：\n${writingPlan}\n` : '') +
        draftBlock +
        `\n【整章写作要求】\n` +
        `1. 按写作思路的分场顺序写（3—4 场，每场都是“当场目标 → 阻力 → 转折（局面至少变一样）→ 新问题/代价”）；因果链清楚，不瞬移、不跳跃。\n` +
        `2. 篇幅以把戏演透为准：不要为凑字写无冲突的环境、动作细节；也不要在 2000 字就草草收尾。\n` +
        `3. 对白铁律：先说人话、直接接住上一句的问/逼/藏，读者一眼能看懂意图与潜台词；严禁答非所问的哑谜对话；主要人物句法分得开。\n` +
        `4. 钱数、物价、期限、时辰、人物状态、谁知道什么，必须与细纲、上一章事实快照和上一章结尾完全一致；细纲没有的精确数字不新造，不心算错。\n` +
        `5. 全章最后落在本章细纲写明的“钩子”上（具体画面/动作/一句短话），自然收住；不喊口号、不总结升华。\n` +
        `6. 格式纯净：直接输出完整小说正文，段间空行，不要任何章节标题、小节编号、解释说明或 Markdown 标记。` +
        (instruction ? `\n\n【作者特别要求（最高优先级，务必落实）】\n${instruction}` : '');
      temperature = 0.72;
      maxTokens = Math.min(8192, Math.max(5800, Math.round(targetWords * 2.4)));
    } else if (task === 'polish') {
      const src = selection || content;
      if (!src.trim()) throw new HttpError(400, '没有可润色的正文：请先在写作台写一些内容');
      const clipped = src.length > 12000 ? src.slice(0, 12000) : src;
      taskBlock =
        `【任务：润色去 AI 味（不伤逻辑、不改对白因果）】\n下面是要润色的文字${selection ? '（章节节选）' : '（整章正文）'}：\n` +
        `<<<原文开始>>>\n${clipped}\n<<<原文结束>>>\n\n` +
        `请按写作约定与柯山梦《晚明》/贼道三痴语感润色：只改语言（去除无病呻吟的 AI 感叹、现代词与翻译腔、压缩多余心理描写、去掉生硬总结句和重复动作、形容词换成具体动作或物件），` +
        `严禁改变情节、数字、人物状态与对话的问答因果关系，严禁把本来听得懂的对话改成哑谜！直接输出润色后的正文，不要解释、不要标题。` +
        (instruction ? `\n额外要求：${instruction}` : '');
      temperature = 0.62;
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

    const ctxLabel = useFull ? '全库资料与长期记忆（全量上下文）' : '章节写作包（仅本章所需）';
    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventionNote}${conventions}\n\n## ${ctxLabel}（约 ${countWords(ctx)} 字）\n${ctx}`;
    const autoReview = body.autoReview !== false && ['fromSummary', 'continue', 'polish'].includes(task);
    const writeCtxForReview = useFull ? buildWriteContext(p.toJSON(), data, { chapterId: ch ? ch.id : '', extraText: instruction }) : ctx;

    // 通用收尾：代码硬校验 + 可选低温度审稿门禁 + 存在硬伤自动外科修稿
    async function finalizeWithGate(rawText, usageAcc) {
      let text = String(rawText || '').trim();
      const lintBefore = runDeterministicLint(text);
      if (!autoReview || !text) {
        return { content: text, lint: lintBefore, review: null, repaired: false };
      }
      let review = null;
      let repaired = false;
      try {
        review = await reviewChapterDraft({ project: p.toJSON(), ch, writeContext: writeCtxForReview, plan: writingPlan, draft: text, lintReport: lintBefore });
        if (review.usage) {
          for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usageAcc[k] += Number(review.usage[k] || 0);
        }
        if (!review.passed) {
          const rep = await repairDraft({ project: p.toJSON(), draft: text, review, writeContext: writeCtxForReview });
          if (rep.usage) {
            for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usageAcc[k] += Number(rep.usage[k] || 0);
          }
          if (rep.repaired) {
            text = rep.content;
            repaired = true;
            review.repaired = true;
            review.lintAfter = rep.lintAfter;
          } else if (rep.skippedReason) {
            review.repairNote = rep.skippedReason;
          }
        }
      } catch (e) {
        review = { score: null, passed: null, error: e.message || '审稿门禁暂不可用', issues: [], lint: lintBefore };
      }
      return { content: text, lint: repaired && review.lintAfter ? review.lintAfter : lintBefore, review, repaired };
    }

    // ---- 从零写整章（fromSummary 且本章无草稿）：分场顺序生成 + 场间状态交接卡 ----
    const oneScene = body.sceneTotal !== undefined && body.sceneIndex !== undefined
      ? { total: Math.max(1, Math.min(6, Number(body.sceneTotal) || 4)), index: Math.max(0, Math.min(5, Number(body.sceneIndex) || 0)) }
      : null;
    if (task === 'fromSummary' && (!content.trim() || oneScene) && !body.singlePass) {
      const weights4 = targetWords >= 2200 ? [0.22, 0.3, 0.3, 0.18] : [0.34, 0.36, 0.3];
      const sceneCount = oneScene ? oneScene.total : weights4.length;
      const weights = sceneCount === weights4.length ? weights4 : Array.from({ length: sceneCount }, () => 1 / sceneCount);
      const loopStart = oneScene ? oneScene.index : 0;
      const loopEnd = oneScene ? oneScene.index + 1 : sceneCount;
      const hadPrior = !!(oneScene && content.trim());
      const parts = hadPrior ? [content.trim()] : [];
      const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      let model = '';
      let lastBridge = null;
      const bridges = [];
      for (let i = loopStart; i < loopEnd; i++) {
        const goal = Math.round(targetWords * weights[i]);
        const lo = Math.max(300, goal - 80);
        const hi = goal + 100;
        const soFar = parts.join('\n\n');
        const isLast = i === sceneCount - 1;
        // 如果上一场刚写完且尚未生成交接卡（例如断点续写单场），先抽一张场间交接卡
        if (soFar && !lastBridge) {
          const bRes = await buildSceneBridge(parts[parts.length - 1], Math.max(0, i - 1), sceneCount);
          if (bRes && bRes.bridge) {
            lastBridge = bRes.bridge;
            if (bRes.usage) {
              for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usage[k] += Number(bRes.usage[k] || 0);
            }
          }
        }
        const bridgeBlock = lastBridge ? `\n${formatSceneBridge(lastBridge)}\n` : '';
        const sceneTask =
          `【任务：写完整章 · 分场输出 · 第 ${i + 1} / ${sceneCount} 场】\n` +
          `章节：${ch ? ch.title : '（未指定）'}\n` +
          `本章细纲：\n${(ch && ch.summary) || '（无细纲）'}\n` +
          (writingPlan ? `\n本章写作思路（第 ${i + 1} 场按其中第 ${i + 1} 段展开；场次不足时按 起—承—转—合 对应）：\n${writingPlan}\n` : '') +
          bridgeBlock +
          (soFar
            ? `\n本章已写正文（第 1—${i} 场，已写 ${countWords(soFar)} 字；必须紧接它往下写，不许重复、改写或概括它写过的事）：\n<<<已写正文开始>>>\n${soFar}\n<<<已写正文结束>>>\n`
            : `\n（本章尚未落笔，从第 1 场开头写起。）\n`) +
          `\n【本次只写第 ${i + 1} 场的正文】硬性要求：\n` +
          `1. 字数严格控制在 ${lo}—${hi} 字（不得超出 ${hi + 60} 字，宁可短）；只写这一场，禁止写标题、场次编号、“第X场”字样，禁止重复段落或回头重述已写内容，不要任何解释。\n` +
          `2. 因果连贯：这一场必须承接上一场交接卡的位置、时间、门/物状态，有“当场目标 → 阻力 → 局面变化 → 新问题/代价”。\n` +
          `3. 对白铁律：先说人话、直接接住上一句问/压的内容，读者一眼能看懂意图；禁止打哑谜和答非所问；主要人物句法分得开。\n` +
          `4. 细节只用来制造压力、反差或人物味道；不要重复交接卡里已禁止的动作；不要用环境流水账凑字数。\n` +
          `5. 钱数、物价、期限、时辰、人物状态、谁知道什么，必须与细纲、交接卡和已写正文完全一致；细纲没写的精确数字不要新造，更不要心算错。\n` +
          (isLast
            ? `6. 这是全章最后一场：落在本章细纲写明的“钩子”上（具体画面/动作/一句短话），自然收住；不喊口号、不总结升华。\n`
            : `6. 这是中途场次：收在一个自然的小转折或新问题上即可，禁止提前写掉后面场次的情节，也不要提前落全章最后的钩子。\n`) +
          `7. 直接输出小说正文，段落之间空一行；不写“本章完”。` +
          (instruction ? `\n\n作者特别要求（最高优先级）：\n${instruction}` : '');
        const out = await chat({
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: sceneTask },
          ],
          temperature: 0.72,
          maxTokens: Math.min(2600, Math.max(850, Math.round(goal * 1.45) + 120)),
          timeoutMs: 240000,
        });
        const text = String(out.content || '').trim();
        if (!text) throw new HttpError(502, `AI 第 ${i + 1} 场没有返回内容，请重试`);
        parts.push(text);
        if (out.usage) {
          for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usage[k] += Number(out.usage[k] || 0);
        }
        model = out.model || model;
        // 为下一场生成结构化场间交接卡（最后一场无需）
        if (i < loopEnd - 1) {
          const bRes = await buildSceneBridge(text, i, sceneCount);
          if (bRes && bRes.bridge) {
            lastBridge = bRes.bridge;
            bridges.push(bRes.bridge);
            if (bRes.usage) {
              for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usage[k] += Number(bRes.usage[k] || 0);
            }
          }
        }
      }
      const joined = (oneScene && hadPrior ? parts.slice(1) : parts).join('\n\n');
      const gated = oneScene ? { content: joined, lint: runDeterministicLint(joined), review: null, repaired: false } : await finalizeWithGate(joined, usage);
      return res.json({
        content: gated.content,
        usage,
        model,
        task,
        chapterId: ch ? ch.id : '',
        contextWords: countWords(ctx),
        sources,
        scenes: sceneCount,
        sceneIndex: oneScene ? oneScene.index : undefined,
        partial: !!oneScene,
        bridges,
        lint: gated.lint,
        review: gated.review,
        repaired: gated.repaired,
        contextMode: useFull ? 'full' : 'compact',
      });
    }

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: taskBlock },
      ],
      temperature,
      maxTokens: Math.min(8192, Math.max(256, maxTokens)),
      timeoutMs: 240000,
    });
    const usage = {
      prompt_tokens: Number((out.usage && out.usage.prompt_tokens) || 0),
      completion_tokens: Number((out.usage && out.usage.completion_tokens) || 0),
      total_tokens: Number((out.usage && out.usage.total_tokens) || 0),
    };
    const gated = await finalizeWithGate(out.content, usage);

    res.json({
      content: gated.content,
      usage,
      model: out.model,
      task,
      chapterId: ch ? ch.id : '',
      contextWords: countWords(ctx),
      sources,
      lint: gated.lint,
      review: gated.review,
      repaired: gated.repaired,
      contextMode: useFull ? 'full' : 'compact',
    });
  })
);

/* ================================================================
 * 独立审稿门禁 + 自动修稿（针对当前章节正文或传入草稿）
 *   POST /api/projects/:pid/ai/review
 *   body: { chapterId, content?, autoRepair? }
 * ================================================================ */
aiProjectRouter.post(
  '/ai/review',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const chapterId = String(body.chapterId || '');
    if (!chapterId) throw new HttpError(400, '缺少 chapterId');
    const data = await loadProjectData(p._id);
    const ch = data.chapters.find((c) => c.id === chapterId);
    if (!ch) throw new HttpError(404, '章节不存在');
    const draft = String(body.content !== undefined ? body.content : ch.content || '').trim();
    if (!draft) throw new HttpError(400, '本章还没有可审校的正文');

    const writeCtx = buildWriteContext(p.toJSON(), data, { chapterId });
    const lint = runDeterministicLint(draft);
    const review = await reviewChapterDraft({
      project: p.toJSON(),
      ch,
      writeContext: writeCtx,
      plan: ch.writingPlan || '',
      draft,
      lintReport: lint,
    });

    const usage = {
      prompt_tokens: Number((review.usage && review.usage.prompt_tokens) || 0),
      completion_tokens: Number((review.usage && review.usage.completion_tokens) || 0),
      total_tokens: Number((review.usage && review.usage.total_tokens) || 0),
    };
    let repairedContent = '';
    let repaired = false;
    if (body.autoRepair && !review.passed) {
      const rep = await repairDraft({ project: p.toJSON(), draft, review, writeContext: writeCtx });
      if (rep.usage) {
        for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usage[k] += Number(rep.usage[k] || 0);
      }
      if (rep.repaired) {
        repairedContent = rep.content;
        repaired = true;
        review.repaired = true;
        review.lintAfter = rep.lintAfter;
      } else if (rep.skippedReason) {
        review.repairNote = rep.skippedReason;
      }
    }

    res.json({
      ok: true,
      chapterId,
      review,
      lint: repaired && review.lintAfter ? review.lintAfter : lint,
      repaired,
      repairedContent,
      usage,
      model: review.model,
    });
  })
);

/* ================================================================
 * 结构化事实快照提取与落库（JSON Fact Sheet）
 *   POST /api/projects/:pid/ai/snapshot  body: { chapterId, force? }
 * ================================================================ */
aiProjectRouter.post(
  '/ai/snapshot',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const chapterId = String(body.chapterId || '');
    if (!chapterId) throw new HttpError(400, '缺少 chapterId');
    const chDoc = await Chapter.findOne({ _id: chapterId, projectId: p._id }).select('-discussions');
    if (!chDoc) throw new HttpError(404, '章节不存在');
    const text = String(chDoc.content || '').trim();
    if (!text) throw new HttpError(400, '本章还没有正文，无法提取事实快照');

    const hash = sha1Short('snap|' + text);
    if (!body.force && chDoc.stateSnapshot && chDoc.stateSnapshotHash === hash) {
      return res.json({ ok: true, cached: true, chapterId, stateSnapshot: chDoc.stateSnapshot });
    }

    const prevDoc = await Chapter.findOne({
      projectId: p._id,
      $or: [{ order: { $lt: chDoc.order } }, { order: chDoc.order, createdAt: { $lt: chDoc.createdAt } }],
    })
      .select('stateSnapshot')
      .sort({ order: -1, createdAt: -1 });

    const out = await extractStateSnapshot({
      project: p.toJSON(),
      ch: chDoc.toJSON(),
      prevSnapshot: prevDoc ? prevDoc.stateSnapshot : null,
      text,
    });
    if (!out.snapshot) throw new HttpError(502, 'AI 未能提取出有效的 JSON 快照，请重试');
    chDoc.stateSnapshot = out.snapshot;
    chDoc.stateSnapshotHash = hash;
    chDoc.markModified('stateSnapshot');
    await chDoc.save();

    res.json({
      ok: true,
      cached: false,
      chapterId,
      stateSnapshot: out.snapshot,
      usage: out.usage,
      model: out.model,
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

    // 6) 结构化事实快照（JSON Fact Sheet，供下一章硬约束承接）
    let stateSnapshot = null;
    if (hasContent) {
      try {
        const chIdx = data.chapters.findIndex((c) => c.id === ch.id);
        const prevSnap = chIdx > 0 ? data.chapters[chIdx - 1].stateSnapshot : null;
        const snapRes = await extractStateSnapshot({
          project: p.toJSON(),
          ch,
          prevSnapshot: prevSnap,
          text: srcText,
        });
        if (snapRes && snapRes.snapshot) {
          stateSnapshot = snapRes.snapshot;
          await Chapter.updateOne(
            { _id: ch.id, projectId: p._id },
            { $set: { stateSnapshot, stateSnapshotHash: sha1Short('snap|' + srcText) } }
          );
        }
      } catch (e) {
        /* 快照提取失败不阻塞主同步 */
      }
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
      stateSnapshot,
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
