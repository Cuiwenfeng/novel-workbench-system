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
  buildStyleProfile,
  detectAiFlavor,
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

const STYLE_DNA =
  '【全书统一文风圣经（所有写作/润色/讨论/人物/大纲任务必须贯彻）】\n' +
  '· 骨（七月新番之严谨）：制度、官职、赋役、后勤、地理、货币平砝与历史人物立场必须经得起细推；人物各有所求、绝不降智凑剧情。允许按《晚明》式渐进工业化合理提前科技（精盐精糖、玻璃香皂、颗粒火药、焦炭炼铁、早代燧发枪直至卷六矿用蒸汽机雏形），但必须写清找匠人、烧银子、试错与供应链成本，绝不一键玄幻。\n' +
  '· 魂（榴弹怕水之诙谐欢乐）：写活鲜活群像与冷幽默反差！一本正经拿算盘解构荒唐世道，用精准市井损话、底层小聪明、一本正经的护短反差与“别人以为你在装逼、其实你真在抠两钱银子”的错位制造天然笑点；禁止低俗玩梗与尬笑段子。\n' +
  '· 肉（贼道三痴之烟火生活）：吃食、粗茶、油灯、湿衣、行会潜规则、穷人米缸与官场人情冷暖都要落到具体物件和动作上，写完有热气、有余味、有风骨。\n' +
  '· 劲（番茄爆款之爽感节奏）：消息、钱、人和险情要转得快，隔几百字就有一笔新账或新麻烦，章尾让人想点下一章——但意思是靠事本身，不是靠旁白出来讲“钩子”“爽点”“局面”。\n' +
  '· 主角红线：崔源前世为华尔街+地下钱庄金融并购巨子，心理如磐石、杀伐果断、外冷内护短，腰悬包铜边乌木小算盘、袖藏朱批黑账簿（绝不写成懦弱发抖的小职员！）；他绝非清账圣人：账权到手必做两套账（明账给东家、暗账记实加自肥——私盐抽成、暗佣茶银、虚报损耗、暗股对分是常规操作，不写成被逼或道德挣扎；唯一底线是不坑替自己卖命的弟兄）。李素商1610年生，冷、感情被折算、看人付钱手抖不抖、从不撒谎（卷一12—15岁严禁违和早恋，卷一第80—84章方才登场）。';

function systemBase(project) {
  return (
    `你是长篇历史穿越争霸小说《${project.title}》的白金主笔与七月新番级考据总编。` +
    (project.volume ? `当前卷：${project.volume}。` : '') +
    (project.era ? `时代背景：${project.era}。` : '') +
    '\n' +
    STYLE_DNA +
    '\n【全库资料铁律（严禁乱造）】\n' +
    '1. 必须严格串联并遵守下方上下文里的全部资料（本章细纲、写作包、上一章结尾、出场人物卡、世界观、资料库联想考据、伏笔、史实与故事时间线、记忆库）。\n' +
    '2. 人物姓名、年龄、身份、阵营、关系、出场状态（在场/离场/死亡）及首次登场章节严格以数据库为准：禁止凭空乱造重要新人物，禁止让离场/死亡/未到登场章次的人物强行提前现身。\n' +
    '3. 历史年份、官职、地理、物价、金融规则与《晚明》式渐进科技树严格对照世界观与资料库；严禁出现无烟火药、机枪、电力电报、内燃机等超代差科幻。\n' +
    '4. 剧情严密承接上一章与细纲，不越过下一章预定节点；伏笔未到回收章节绝不提前揭晓。\n' +
    '【防强框 / 防降智五条死律（最高优先级）】\n' +
    '· **管辖权与利益链铁律**：凡写施压/查账/防备/告发，先核清“谁管哪口锅”。商贾（如周洪德）管私商债与粮船，**管不到**县衙户房官账；官府旧锅归幕友/衙门内部线，两条线严禁串台或把把柄用反！\n' +
    '· **明牌算账铁律（严禁跳题空算）**：凡写考校/模拟账/对账/做局拆假账，**必须逐笔写出真实可验算的数字**（建议 4—8 笔），并亲自核平「各分项笔数之和 = 总笔数」与「旧管+新收-开除=实在」。**严禁**写“报了一串十七个数字/语速像倒豆子”后直接跳出答案！\n' +
    '· **能力边界与互补铁律**：新手学本事必须借助纸笔/算筹、留出停顿与认知盲点，绝不写成一听就会的人肉速记机；好戏靠互补（如钱默算平、沈云姝抓假名目）。\n' +
    '· **跨章小事实零漂移**：提及前章赚到的钱、欠的债、物件来历与时间节点时，必须严格对齐「硬事实清单」与上章快照，严禁张冠李戴（如把码头代写家书得14文错写成书局抄书）。\n' +
    '· **纯净正文与年代死线**：禁止混入任何 `**`/`###` Markdown 符号或英文单词；严禁提前出现未铸钱币或未生人物（如天启二年禁写宽永通宝、郑成功）。\n' +
    '【可读性与对白铁律】\n' +
    '5. **先写顺、再写趣**：因果链清楚（上一件事为何引起下一件事），时间、地点、钱数、物品归属、“谁知道什么”前后严丝合缝。\n' +
    '6. **对白必须说人话、有火花、能接茬**：上一句在问/逼/藏/损什么，下一句直接接住、顶回、讨价还价或冷幽默反将一军——读者一眼听懂！**严禁**为了装深沉写成答非所问的哑谜句。\n' +
    '7. **去 AI 味（最高优先级，违反即算硬伤）**：\n' +
    '  · 只用具体名词和动作（算盘珠、铜钱、桐油味、草鞋底盐霜、屋檐滴水），**不写抽象形容词和空泛心理**（气氛凝重、空气仿佛凝固、一股寒意、五味杂陈、某种说不出的感觉）；看不见摸不着的东西不要写。\n' +
    '  · 主角“他/她”做主语连续不超过两个短句；之后换人名、换动作或换视角（“崔源”“赵虎”“老周”）。\n' +
    '  · 短句长句交错：动作、对话短段；场面、铺陈长段（40—80 字）；**不要整章都是短段**，也不要整章都是长段。\n' +
    '  · 对话口语化、带方言/行话/市井损话；每句对话都要接住上一句，不得各说各话。\n' +
    '  · 章末落在具体动作、物件或一句短话上，**禁止总结、升华、预告“一切才刚开始”**。\n' +
    '  · 严禁套话：深吸一口气/眼神一凛/嘴角勾起一抹冷笑/空气仿佛凝固/难以言喻/不由自主/赫然/只见/仿佛/似乎/某种/仿佛整个世界/这一刹那/下一秒。\n' +
    '  · 破折号全章≤2处；“不是…而是…”全章≤1处；不要写等长短句排比。\n' +
    '  · 每章对话（引号内文字）占全章字数的 25%—45%，对话是推动戏的主体，不是叙述的装饰。\n' +
    '  · 文风样本（见写作包「文风锚点」）只用来校准手感，**禁止抄其中的句子、人名、物件和情节**。\n' +
    '  · 古代对白禁用现代商业/互联网黑话（集团/公司/股权/CEO/报表/现金流/KPI等换成字号、股分、财副、账册、头寸、考成）。\n' +
    '8. **每场戏要转一点**：信息、钱、关系、危险、消息至少变一样；收尾落在具体动作/画面/一句短话上，绝不喊口号或自我升华。'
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
    const planHash = sha1Short(`p4|${chDoc.title}|${chDoc.summary || ''}|${prevSig}|${withLib ? 'full' : 'compact'}`);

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
      `一、本章硬事实（逐条列死，4—6 条，每条一句话）：①时间/地点/距关键节点倒计时；②钱数与换算（金额一律照抄写作包已有数字，不新造、不补出“几两三钱几分”的零碎数字）；③**各角色权限边界（谁管哪口锅、谁管不到什么，防商官串台）**；④**若本章有算账/考校/拆假账/做局戏，必须提前在此把全部题目数字和验算等式写死核平**；⑤关键人物状态与“谁知道什么”、本章结束时哪些事变了（只写具体的事：谁拿到什么、谁知道了什么、谁被扣了什么）。\n` +
    `   注意：这份思路是给你自己看的施工图，不要出现“局面变化”“爽点”“钩子”“读者”“番茄”这类词；正文写作时同样禁止出现。\n` +
      `二、分场（3—4 场；每场必须让具体的事往前走一步）：\n` +
      `  第1场｜地点·时间：……\n` +
      `    · 本场要办成的事（谁想干什么，具体到动作或一句话）：……\n` +
      `    · 谁或什么在拦着，为什么不能容易得手：……\n` +
      `    · 本场结束时什么东西变了（谁得了/失了钱物、谁知道了什么、关系或危险怎么变——只写具体的，不写“局面变化”四个字）：……\n` +
      `    · 这一场停在哪里：……\n` +
      `    · 本场那句最出彩的话或最脏/最冷的细节（市井损话/冷幽默反差/烟火气）：……\n` +
      `    · 谁对谁说什么（他真正想藏/想套/想怼什么；哪一句最机灵带劲）：……\n` +
      `  （第2、3、4场同格式）\n` +
      `三、全章收尾：必须落在本章细纲里写明的那句收束（钩子）上——写出具体收束画面（谁、在哪、刚发生什么、最后一句或最后一个动作）。\n` +
      `四、避坑（最多 4 条）：明确点出本章最易出现的权限串台、跳题空算/笔数错、人物超人速记、跨章小事实混淆（如钱财来源）、木头人对白，以及最易犯的网文 AI 腔：空泛心理、短段齐刷刷、章末升华、“他”字连用。\n` +
      `直接输出上述四部分纯文本，不要客套话，不要 markdown 标题符号。`;

    const ctxLabel = withLib ? '全库资料与长期记忆（全量上下文）' : '章节写作包（仅本章所需）';
    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## ${ctxLabel}（约 ${countWords(ctx)} 字）\n${ctx}`;
    const out = await chat({
      model: aiModels().chat,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: taskBlock },
      ],
      temperature: 0.65,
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
        `1. 这场要办成一件事：谁想干什么、谁或什么在拦、结束时什么东西变了（钱物/信息/关系/危险，至少变一样）；\n` +
        `2. 对白必须直接接茬、说人话、有市井机锋或冷幽默反差；主要人物口吻一眼分得开，绝不写木头人对话；\n` +
        `3. 吃食、铜钱、手艺、行规要落到具体物件上；金融/算账操盘用大白话比方的**同时**照样把数字摆清楚；\n` +
        `4. 钱数、期限、时辰、谁知道什么必须和上文一致；\n` +
        `5. 只写看得见、摸得着的东西：不写气氛凝重、空气凝固、一股寒意、五味杂陈这类空泛词；不写“这一幕仿佛……”式旁白；主角“他”做主语最多连用两个短句；破折号全段≤1处；“不是…而是…”不出现；\n` +
        `6. 不要复述细纲原句，不要写标题/序号/Markdown，不要总结全章，不要在非收尾处收束全章；章末不要升华，不要写“一切才刚刚开始”，只落在一个具体动作、一件东西或一句短话上。\n` +
        `直接输出小说正文，段落之间空一行。` +
        (instruction ? `\n作者额外要求（最高优先级）：${instruction}` : '');
      temperature = 0.9;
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
        `1. 按写作思路的分场顺序写（3—4 场），每场都要让具体的事往前走一步（谁想干什么 → 谁或什么在拦 → 结束时谁得了/失了钱物、知道了什么、关系或危险怎么变）；因果链清楚，不瞬移、不跳跃。\n` +
        `2. 篇幅以把戏演透为准：该长的场面铺开写（40—80 字一段），该利落的动作短句收住；不要为凑字写无冲突的环境细节，也不要在 2000 字就草草收尾。\n` +
        `3. 对白占全章 25%—45%：先说人话，直接接住上一句的问/逼/藏，融进市井损话、冷幽默反差和烟火气（吃食、手艺、穷人算盘、损友互怼），严禁答非所问的哑谜与木头人对话。\n` +
        `4. 算账/做局戏：必须逐笔写出真实可验算的数字再给结论（严禁“报了一串数字”后直接蹦答案）；每个数字都要有参照物（“三十两，够五口人吃半年”）。钱数、物价、期限、时辰、人物状态、谁知道什么必须与细纲、上一章事实快照和上一章结尾完全一致，绝不乱编数字。\n` +
        `5. **去 AI 味硬规则**：\n` +
        `   - 只写能看见、听见、摸到、闻到的东西（铜钱声、桐油味、雨滴砸瓦盆）；不写“气氛”“空气仿佛凝固”“一股寒意”“五味杂陈”“仿佛”“似乎”“某种”“几不可察”这类空泛词；心理活动改成动作或一句话。\n` +
        `   - **全章比喻（“像/好像/仿佛/如同/似的”打比方）最多 1 处**；凡是“像绷紧的弓弦/像泼豆子/冷得像石头/白得像纸”这类比喻一律不用，改成白描动作或实物（“虎口青筋鼓起”“脸没了血色”“唇皮发白”）；“X不接那句”的说明腔也不要写。\n` +
        `   - 主角“他/她”做主语最多连用两个短句，之后换人名、换动作或换人视角。\n` +
        `   - 段落长短交错，不要整章都是三四十字的短段。\n` +
        `   - 破折号全章≤2处；“不是…而是…”全章≤1处；不写等长短句排比。\n` +
        `   - 章末落在细纲写明的那句收束上（具体画面/动作/一句短话）；不喊口号、不总结升华、不写“一切才刚刚开始”。\n` +
        `   - 可参考写作包「文风锚点」的句长比例和手感，但**禁止抄其中任何句子、人名、物件和情节**。\n` +
        `6. 格式纯净：直接输出完整小说正文，段间空行，不要任何章节标题、小节编号、解释说明或 Markdown 标记。` +
        (instruction ? `\n\n【作者特别要求（最高优先级，务必落实）】\n${instruction}` : '');
      temperature = 0.9;
      maxTokens = Math.min(8192, Math.max(5800, Math.round(targetWords * 2.4)));
    } else if (task === 'polish') {
      const src = selection || content;
      if (!src.trim()) throw new HttpError(400, '没有可润色的正文：请先在写作台写一些内容');
      const clipped = src.length > 12000 ? src.slice(0, 12000) : src;
      taskBlock =
        `【任务：润色去 AI 味（不伤逻辑、不改对白因果）】\n下面是要润色的文字${selection ? '（章节节选）' : '（整章正文）'}：\n` +
        `<<<原文开始>>>\n${clipped}\n<<<原文结束>>>\n\n` +
        `请按「七月新番之严谨 × 榴弹怕水之冷幽默鲜活 × 贼道三痴之市井烟火 × 番茄快节奏」精修润色：\n` +
        `1. 彻底清除 AI 套话（深吸一口气/眼神一凛/嘴角勾起/空气仿佛凝固/难以言喻/不由自主/赫然/只见/仿佛/似乎/某种）；\n` +
        `2. 把空泛心理与抽象比喻（气氛凝重、一股寒意、五味杂陈、说不出什么感觉）换成具体动作、物件或一句带味道的话；\n` +
        `3. 主角“他/她”做主语连用过多的段落，改换成人名、动作或换人视角；\n` +
        `4. 破折号全章压到 2 处以内；“不是…而是…”压到 1 处以内；等长短句排比拆开，长段短段交错；\n` +
        `5. 章末若在总结、升华、预告未来，改成本章事件本身停在一个具体动作、一件东西或一句短话上；\n` +
        `6. **绝不把文章改干瘪！** 遇到呆板平淡的对话或说教，顺手添出符合身份的机灵接茬、冷幽默反差、算盘比喻或具体吃食/器物烟火细节，让人物活起来；\n` +
        `7. 严禁改变情节、数字、人物状态与对话因果关系。直接输出润色后的正文，不要解释、不要标题。` +
        (instruction ? `\n额外要求：${instruction}` : '');
      temperature = 0.8;
      maxTokens = Math.min(8192, Math.round(countWords(clipped) * 2.2) + 400);
    } else if (task === 'check') {
      const bodyText = content.length > 10000 ? content.slice(0, 10000) : content;
      const subject = bodyText || (ch && ch.summary) || '（空）';
      taskBlock =
        `【任务：全库一致性与去 AI 味检查】\n请严格对照上下文包里的全套数据库资料（总纲、历史人物使用表、写作约定、人物卡、世界观、伏笔、史实与故事时间线），检查本章${bodyText ? '已写正文' : '摘要大纲（正文尚未写）'}：\n` +
        `<<<待检查内容开始>>>\n${subject}\n<<<待检查内容结束>>>\n\n` +
        `输出一份犀利简要的编辑体检报告（不要重写正文，直指问题别夸彩虹屁），按序列出：1）AI 味套话 / 心理描写过长 / 强行钩子（原句 → 改法）；2）现代词或明清官职/称谓/物价穿帮（原句 → 替换建议）；3）人设、口吻或出场状态不符（对照人物库，严防把崔源写懦弱）；4）时间线、史实或科技攀爬衔接隐患；5）伏笔照应与节奏；6）**爽感、幽默反差与烟火气诊断**（哪里太干瘪像流水账/木头人对话，怎么加一句冷幽默或大白话算盘比喻就能变活）。` +
        `某项没有问题就写“无”。全文控制在 700 字内，直接输出报告。` +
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
    const styleProfile = buildStyleProfile(data.chapters, { excludeId: ch ? ch.id : '' });

    async function finalizeWithGate(rawText, usageAcc) {
      let text = String(rawText || '').trim();
      const lintBefore = runDeterministicLint(text);
      let aiFlavor = text ? detectAiFlavor(text, styleProfile) : null;
      let repaired = false;
      if (!autoReview || !text) {
        return { content: text, lint: lintBefore, review: null, repaired: false, aiFlavor };
      }
      // AI 味超阈值：先整体润一遍去 AI 味（不改情节与数字），再进审稿门禁
      if (aiFlavor && aiFlavor.score < 90) {
        try {
          const aiFixTask =
            `【任务：去 AI 味重写（只改腔调，不改情节、数字、人物状态与对话因果）】\n` +
            `下面是一章小说初稿，AI 味体检 ${aiFlavor.score} 分（低于 90 分）。请把它改得像人写的网文：\n` +
            `1. 清除套话（深吸一口气/眼神一凛/嘴角勾起/空气仿佛凝固/难以言喻/不由自主/赫然/只见/仿佛/似乎/某种）；\n` +
            `2. 空泛心理、抽象比喻改成具体动作、物件或一句带味道的话；\n` +
            `3. 主角“他/她”做主语过多处改换人名、动作或换人视角；\n` +
            `4. 破折号压到全章 2 处以内；“不是…而是…”压到 1 处以内；长短段交错；\n` +
            `5. 章末若在升华/预告，改成本章事件本身停在一个具体动作、一件东西或一句短话上；\n` +
            `6. 严禁改变情节顺序、金额、日期、人物状态与对话因果，严禁缩水删段（字数不少于原文 90%）。\n` +
            `原文：\n<<<原文开始>>>\n${text.slice(0, 12000)}\n<<<原文结束>>>\n` +
            `直接输出改好后的完整正文，段间空行，不要任何解释。`;
          const fixedOut = await chat({
            messages: [
              { role: 'system', content: system + '\n\n【本轮额外身份：去 AI 腔专业改稿人】只做语言与节奏改造，绝不改剧情、数字、人物状态、对话因果；保留原文的对话密度和细节，不删段、不缩水。' },
              { role: 'user', content: aiFixTask },
            ],
            temperature: 0.72,
            maxTokens: Math.min(8192, Math.max(2400, Math.round(countWords(text) * 2.1) + 400)),
            timeoutMs: 240000,
          });
          const fixedText = String(fixedOut.content || '').trim();
          if (fixedOut.usage) {
            for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usageAcc[k] += Number(fixedOut.usage[k] || 0);
          }
          if (fixedText && countWords(fixedText) >= countWords(text) * 0.82) {
            text = fixedText;
            aiFlavor = detectAiFlavor(text, styleProfile);
            repaired = true;
          }
        } catch (e) {
          // 去AI味重写失败不阻断，沿用原稿；下方审稿门禁仍会标 ai_flavor 问题
        }
      }
      const lintBeforeReview = runDeterministicLint(text);
      let review = null;
      try {
        review = await reviewChapterDraft({ project: p.toJSON(), ch, writeContext: writeCtxForReview, plan: writingPlan, draft: text, lintReport: lintBeforeReview });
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
        review = { score: null, passed: null, error: e.message || '审稿门禁暂不可用', issues: [], lint: lintBeforeReview };
      }
      aiFlavor = text ? detectAiFlavor(text, styleProfile) : aiFlavor;
      return { content: text, lint: repaired && review.lintAfter ? review.lintAfter : lintBeforeReview, review, repaired, aiFlavor };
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
          `2. 因果连贯：这一场必须承接上一场交接卡的位置、时间、门/物状态，做到：谁想干什么 → 谁或什么拦着 → 结束时谁得了/失了钱物、知道了什么、关系或危险怎么变。\n` +
          `3. 对白与趣味：先说人话、直接接茬、带点市井机锋或冷幽默反差；让人物活色生香，兼顾七月新番之严谨与贼道三痴之烟火气，场面铺开写（40—80 字的段）与短促动作段交错；金融算计附一句大白话比喻，同时把数字摆清。\n` +
          `4. 细节只用来制造压力、反差、笑点或人物味道；不要重复交接卡里已禁止的动作；不要用环境流水账凑字数。\n` +
          `5. 钱数、物价、期限、时辰、人物状态、谁知道什么，必须与细纲、交接卡和已写正文完全一致；细纲没写的精确数字不要新造，更不要心算错。\n` +
          `6. **去 AI 味硬规则**：只写能看见、听见、摸到、闻到的（雨点砸瓦盆、算珠响、草鞋底盐霜），不写“气氛凝重/空气仿佛凝固/一股寒意/五味杂陈/仿佛/似乎/某种/几不可察/嘴角几不可见”这类空泛词；主角“他/她”做主语最多连用两个短句，之后换人名或换动作；不写等长短句排比；**这一场不准用比喻**（“像/好像/仿佛/如同/似的”打比方一律不要；“像绷紧的弓弦”“像泼豆子”“冷得像石头”更是禁用），改成白描动作或实物；破折号这一场最多 1 处；“不是…而是…”不出现；心理活动改成动作或一句短话；对话必须直接接住上一句，不要先来一句“X不接那句，说……”的说明腔；不抄写作包「文风锚点」里的任何句子；引号里的对话至少占本场 1/3（对话是主体，不是叙述的装饰），对话要带方言味、市井味、损话或行话。\n` +
          (isLast
            ? `7. 这是全章最后一场：落在本章细纲写明的那句收束上（具体画面/动作/一句短话），自然停住；不喊口号、不总结升华、不写“一切才刚刚开始”。\n`
            : `7. 这是中途场次：停在一个自然的小转折或新麻烦上即可，禁止提前写掉后面场次的情节，也不要提前收全章。\n`) +
          `8. 直接输出小说正文，段落之间空一行；不写“本章完”。` +
          (instruction ? `\n\n作者特别要求（最高优先级）：\n${instruction}` : '');
        const out = await chat({
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: sceneTask },
          ],
          temperature: 0.9,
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
      const gated = oneScene
        ? { content: joined, lint: runDeterministicLint(joined), review: null, repaired: false, aiFlavor: joined ? detectAiFlavor(joined, styleProfile) : null }
        : await finalizeWithGate(joined, usage);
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
        aiFlavor: gated.aiFlavor,
        contextMode: useFull ? 'full' : 'compact',
      });
    }

    // 专门模式：task='free' 且 body.aiFlavor==='rewrite'（或 task='polish' 且只去AI味）→ 去AI味重写
    const aiFlavorRewrite = body.aiFlavor === 'rewrite' && (task === 'polish' || task === 'free') && (selection || content).trim();
    if (aiFlavorRewrite) {
      const src = (selection || content).trim().slice(0, 12000);
      const nowLint = runDeterministicLint(src);
      const before = detectAiFlavor(src, buildStyleProfile(data.chapters, { excludeId: ch ? ch.id : '' }));
      const rewriteTask = (taskBlock || '') +
        `\n\n【额外要求：这是纯粹的“去 AI 味重写”】原稿体检 ${before ? before.score : '—'} 分（${before ? before.verdict : ''}）。请逐段重写语言，保住全部情节/数字/人物状态/对话因果与字数（不少于原文 85%），按上方「去 AI 味」规则与写作包「文风锚点」的手感改，直接输出改好的完整正文。`;
      const out = await chat({
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: rewriteTask },
        ],
        temperature: 0.72,
        maxTokens: Math.min(8192, Math.max(2400, Math.round(countWords(src) * 2.2) + 400)),
        timeoutMs: 240000,
      });
      const usage = {
        prompt_tokens: Number((out.usage && out.usage.prompt_tokens) || 0),
        completion_tokens: Number((out.usage && out.usage.completion_tokens) || 0),
        total_tokens: Number((out.usage && out.usage.total_tokens) || 0),
      };
      const fixedText = String(out.content || '').trim();
      const after = fixedText ? detectAiFlavor(fixedText, buildStyleProfile(data.chapters, { excludeId: ch ? ch.id : '' })) : null;
      return res.json({
        content: fixedText,
        usage,
        model: out.model,
        task,
        chapterId: ch ? ch.id : '',
        contextWords: countWords(ctx),
        sources,
        lint: fixedText ? runDeterministicLint(fixedText) : nowLint,
        review: null,
        repaired: false,
        aiFlavor: after,
        aiFlavorBefore: before,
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
      aiFlavor: gated.aiFlavor,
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

    const finalText = repaired && repairedContent ? repairedContent : draft;
    res.json({
      ok: true,
      chapterId,
      review,
      lint: repaired && review.lintAfter ? review.lintAfter : lint,
      aiFlavor: detectAiFlavor(finalText, buildStyleProfile(data.chapters, { excludeId: chapterId })),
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
    const useFull = body.withLibrary === true;
    const mods = { ...DEFAULT_MODS, chapterBody: false, library: useFull };
    const ctx = useFull
      ? buildContextText(p.toJSON(), data, { chapterId, mods })
      : buildWriteContext(p.toJSON(), data, { chapterId, extraText: userMessage });
    const sources = summarizeSources(data, mods);

    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    const discussRules =
      '\n## 当前模式：边写边聊 · 白金主编级讨论与改稿\n' +
      '- 你的身份不是哄人开心的客服，而是**懂七月新番严谨历史、懂榴弹怕水/贼道三痴幽默烟火、懂番茄完读率爽点**的毒舌金牌搭档！\n' +
      '- 讨论铁律：① 绝不盲目吹捧“写得真棒/很有画面感”，有漏洞、拖沓、人物木讷或账目穿帮**直接一针见血点破**；② 主动引用上方上下文里命中的人物卡、世界观、资料库考据、伏笔或时间线作依据；③ 给构思建议时，默认抛 **2—3 套差异化方案**（简明标出各自爽点、冷幽默反差、历史合理性与对后续伏笔的影响），方便作者拍板；④ 若涉及科技攀爬，按《晚明》式渐进工艺（原料→匠人→试错→成本）帮作者算清！\n' +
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

    const ctxLabel = useFull ? '全库资料与长期记忆（全量上下文）' : '章节精准写作包（自动联动人物/世界观/资料库考据/伏笔/时间线/记忆）';
    const system = `${systemBase(p)}${discussRules}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## ${ctxLabel}（约 ${countWords(ctx)} 字）\n${ctx}`;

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
      temperature: 0.55,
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
      `你是长篇历史小说《${p.title}》的人物设定大师，深谙「榴弹怕水×贼道三痴」鲜活群像之道。时代：天启二年（1622）前后，晚明，江南／闽南／东番／南洋。` +
      '铁律：名字要符合晚明地域命名习惯，绝不带网文烂俗感；身份、职业、口音贴合当前场景时空；不得与已有人物重名或冲突；' +
      '**拒绝写简历式木头人！** 哪怕路人也要给“一个鲜活小私心/口头禅 + 一个具体的职业标志动作/物件”；配角与主角团必须写出**有趣的人性反差**（例如怕老婆却死忠、嘴上抠门却重义、满口官腔却贪两文茶钱），以及为什么会和主角形成化学反应！只输出 JSON，不要解释。';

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
      `你是长篇历史小说《${p.title}》的正文主笔，文风融合：七月新番的写实严谨 × 榴弹怕水的冷幽默鲜活 × 贼道三痴的市井烟火。` +
      '铁律：新人物必须「自然出现在本章正在发生的事里」，不能凭空蹦出来；禁止写得像冷冰冰的木头桩子——要带点活人的算计、烟火小动作或机灵接茬；不改动已有情节，不提前剧透后续；只输出可无缝接在正文后的出场段落，不要标题、不要引号外的说明。';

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
const ENRICH_CATS = ['史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '素材', '设定', '其他'];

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
      `你是历史小说《${p.title}》的「七月新番级」史料考据与写作军师，负责把作者给的一条简短线索扩充成**既能核对史实、又能直接搬进正文写爽写趣**的高密度考据卡！` +
      '铁律：只依据下方「参考资料」与公认史实；严禁编造不存在的史籍名、卷数、页码或虚假年份；参考资料之间有出入需注明；无法确认的细节写「（待核）」。同时紧扣本书方向：**金融海商起盘 + 《晚明》式渐进科技攀爬（精盐精糖/玻璃/香皂/焦炭炼铁/早代燧发枪/卷六早代蒸汽机）助力造富与后期造反**，挖掘能给主角当刀使、能制造冷幽默反差或当众清算名场面的实战切口！只输出 JSON。';
    const user =
      `【作者输入】\n资料标题 / 主题：${title}\n作者已写的简介 / 草稿（可能为空）：${brief || '（空）'}\n` +
      (hintCat ? `作者预选分类：${hintCat}\n` : '') +
      `\n【外部检索到的参考资料（真实来源，优先引用，可用「据参考1/2」标注）】\n${refBlock}\n\n` +
      `【本项目已有资料 / 设定（用于对齐小说口径，可参考引用）】\n${localBlock}\n\n` +
      '请输出一个 JSON 对象（字段如下）：\n' +
      '{"title":"资料标题（简洁规范，24 字以内）",' +
      '"category":"分类（只能从：史实·海战、史实·人物、史实·制度、史实·金融、考据·勋贵、素材、设定、其他 中选一个）",' +
      '"source":"来源（真实出处：《明史·XX》等公认史籍或「中文维基百科·条目名」；多个用 / 分隔；没把握就写「公认史实整理（细数待核）」绝不瞎编）",' +
      '"tags":"标签（4—7 个，逗号分隔，便于写作台自动联想检索）",' +
      '"excerpt":"内容摘录（**500—900 字**，必须用换行分成四小段，干货密度拉满）：\\n一、【核心史实脉络】（时间/地点/人物/因果/结局，明确年份与「据参考1」或「（待核）」）\\n二、【制度与银钱门道】（官私怎么收钱、怎么抽成、怎么打仗或卡脖子，拆清利益链）\\n三、【正文画面与行话细节】（物价参照、器物称谓、穿着礼节、可让读者一秒入戏的烟火质感）\\n四、【本书实战切入点】（主角怎么借这事造富/爬科技/布局清算/制造冷幽默吐槽，严禁写成百科复读机）",' +
      '"note":"作者备注（30—80 字）：最适合用在哪个卷次/剧情节点，以及最需要注意的历史/算术/口径细节",' +
      '"url":"参考资料有链接就填参考1的链接，否则留空"}';

    const out = await chat({
      model: aiModels().review,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.25,
      maxTokens: 2800,
      json: true,
    });
    const obj = parseJsonLoose(out.content);
    if (!obj || typeof obj !== 'object') throw new HttpError(502, 'AI 返回格式无法解析，请重试');

    const fields = {
      title: String(obj.title || title).trim().slice(0, 80) || title,
      category: ENRICH_CATS.includes(obj.category) ? obj.category : hintCat || '其他',
      source: String(obj.source || '').trim().slice(0, 160),
      tags: String(Array.isArray(obj.tags) ? obj.tags.join(', ') : obj.tags || '').trim().slice(0, 120),
      excerpt: String(obj.excerpt || '').trim().slice(0, 3000),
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
    const useFull = body.withLibrary === true;
    const mods = { ...DEFAULT_MODS, chapterBody: false, library: useFull };
    const ctx = useFull
      ? buildContextText(p.toJSON(), data, { chapterId: '', mods })
      : buildWriteContext(p.toJSON(), data, { chapterId: '', extraText: [body.chapterTitle, body.chapterDetail, body.volumeTitle, instruction].filter(Boolean).join('\n') });
    const sources = summarizeSources(data, mods);
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## ${useFull ? '全库资料与长期记忆（全量上下文）' : '精选上下文包'}（约 ${countWords(ctx)} 字）\n${ctx}`;

    let userPrompt = '';
    let temperature = 0.55;
    let maxTokens = 2600;
    let wantJson = false;

    if (mode === 'diagnose') {
      userPrompt =
        '【任务：全书总纲深度诊断与优化建议】\n' +
        '请站在**番茄爆款头部主编 + 七月新番级历史考据顾问**双视角，严格对照资料（总纲、首卷 30 章细纲、人物库、世界观、史实与科技攀爬表、伏笔台、记忆库），输出一份毒辣犀利、直接可落地的诊断报告（700—1100 字）：\n' +
        '一、核心优势（2—3 条：本大纲最炸裂的爆点、金融/《晚明》式科技联动与群像看点）\n' +
        '二、番茄留存与节奏风险（前 10 章及第 11—30 章：哪里过闷、爽点密度不够、缺冷幽默调剂或钩子不够狠，给具体改法）\n' +
        '三、史实、时间线、科技攀爬与伏笔隐患（查冲突、查出场过早、查技术跳跃是否缺铺垫）\n' +
        '四、最值得立刻落地的 3 个高价值改动（精确到卷/章、怎么改成又严谨又好笑又爽）\n' +
        (instruction ? `\n作者重点关切：${instruction}` : '');
      temperature = 0.4;
      maxTokens = 2400;
    } else if (mode === 'refineChapter') {
      const chNo = Number(body.chapterNo) || 0;
      const chTitle = String(body.chapterTitle || '').trim();
      const chDetail = String(body.chapterDetail || '').trim();
      wantJson = true;
      userPrompt =
        `【任务：优化并完善「第${chNo || '?'}章 ${chTitle}」分章细纲】\n` +
        `当前总纲细纲：\n${chDetail || '（空）'}\n` +
        (instruction ? `\n作者修改要求（最高优先级）：${instruction}\n` : '') +
        '\n请严格按“七月新番之严谨 × 榴弹怕水之诙谐欢乐 × 贼道三痴之烟火质感 × 番茄爆款爽点钩子”标准优化本章细纲，足以撑起 2800—3200 字饱满正文。\n' +
        '只返回一个 JSON 对象：\n' +
        '{"analysis":"诊断与优化要点（120—240 字，直说补强了哪处爽点/笑点/烟火细节/考据依据）",' +
        '"outlineText":"规范分章细纲（含 功能 / 情节 / 人情锚点 / 爽点 / 史锚 / 钩子 六项，共 280—480 字）",' +
        '"summaryDraft":"可直接写入写作台「本章摘要」的精炼版细纲（200—320 字，末尾附【本章人物：…】）"}';
      temperature = 0.55;
      maxTokens = 2200;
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
      model: aiModels().plan,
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
