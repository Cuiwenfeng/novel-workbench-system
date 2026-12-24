import { Router } from 'express';
import crypto from 'node:crypto';
import { Chapter, Timeline, Character, Memory } from '../models.js';
import { aiStatus, chat, aiModels } from '../services/ai.js';
import { loadProjectData } from '../services/data.js';
import { buildContextText, buildChapterPack, renderPackText, parseMods, DEFAULT_MODS, summarizeSources } from '../services/context.js';
import {
  runDeterministicLint,
  buildSceneBridge,
  formatSceneBridge,
  reviewChapterDraft,
  repairDraft,
  extractStateSnapshot,
  buildStyleProfile,
  detectAiFlavor,
  detectEngagement,
  formatAiFlavor,
  formatEngagement,
  getStylePreset,
  crossAuditChapter,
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

const AI_TASKS = ['continue', 'fromSummary', 'polish', 'dramatize', 'check', 'free'];

const STYLE_DNA =
  '【全书文风灵魂（七月新番之骨 × 榴弹怕水之魂 × 贼道三痴之肉 × 爆款翻页节奏）】\n' +
  '· 骨（写实硬核）：晚明制度、赋役、货币平砝、账目加减与历史立场经得起细推；人物各怀鬼胎、绝不降智凑戏。渐进科技（精盐精糖、玻璃香皂、颗粒火药、焦炭炼铁等）必须写清匠人、本钱、试错与供应链。\n' +
  '· 魂（冷幽默反差与鲜活群像）：用一本正经的算盘解构荒唐世道，用市井损话、底层小聪明、护短反差与“别人以为你在装高深、其实你在抠两钱银子”的错位制造天然笑点；禁止低俗玩梗。\n' +
  '· 肉（烟火气与土味妙喻）：吃食、粗茶、油灯、湿衣、行会潜规则、穷人米缸与官场人情冷暖都要落到具体物件和动作上；**鼓励接地气的晚明市井土味比方**（如“神色平淡得像看一袋掺沙糙米”“嗓音平得像拉锯”“沉得像秤砣落砖”），严禁酸腐 AI 烂喻（如“像绷紧的弓弦”“像无形利剑”“仿佛整个世界”）。\n' +
  '· 劲（强阅读兴趣与翻页欲）：每场戏必须有**活人博弈与利益拉扯**——对手和配角都有自己的私心、敷衍、拿捏或反咬，绝不能当只会问“多大？那怎么办？”的捧哏工具人；情绪要有「压/疑 → 试探/顶回 → 反将/破防 → 意外或暗爽」的拍子！\n' +
  '· 主角红线与去标签复读（极重要）：崔源前世为华尔街+地下钱庄金融并购巨子，心如磐石、杀伐果断、外冷内护短，也绝非清账圣人（账权到手必做阴阳两套账自肥，底线是不坑替自己卖命的弟兄）。**切忌每章反复强调“我会算账”或把一切人情、日常、恩怨都硬往“账本/记账/算盘/点朱”上强套！** 精通数字与金融应通过他不动声色的职业本能自然流露（扫一眼就能估算成色、秤头、价差、损耗、现金周期与对方底牌），让读者自己感觉到他精于算计，而不是借主角或旁白反复喊“这笔账/记账了/账归算盘”。乌木小算盘和朱批黑账簿是重器，只在真正的大账对决、核心大仇或阶段清算时亮出，日常章绝不打卡式摸算盘、记黑账。李素商1610年生，冷、从不撒谎、看人付钱手抖不抖（卷一12—15岁禁早恋，第80—84章方登场）。';

const GOOD_VS_BAD_DEMOS =
  '【❌ AI腔死水 vs ✅ 活人好戏（务必吃透手感，绝不照抄句子）】\n' +
  '1. 开篇入戏：\n' +
  '   ❌ 二月初八，天刚亮。华亭的江雾比腊月还磨人。风带着水汽，钻进骨头缝里。\n' +
  '   ✅ 辰时刚过，一筐咸鱼干“咚”地墩在舱板上，溅了崔源半截裤脚。赵虎蹲在缆桩边吐了口唾沫，拿眼角斜他：“秀才，昨儿少记的半斤腊肉，船主可催着补账呢。”\n' +
  '2. 对白与配角（消灭捧哏问答与嘴替讲大纲）：\n' +
  '   ❌ “先生，您又算账呢？”“算一笔大账。”“多大？”“三百两。”“那怎么办？”“把数变成账。”\n' +
  '   ✅ 赵虎蹲在柱根啃冷饼，腮帮子鼓着含糊问：“秀才，天天拿炭条涂鞋垫纸，能涂出二两烧刀子不？”崔源算珠不停，啪地拨落一粒：“涂不出烧刀子，能涂出王船头少记你的那半斤腊肉。”赵虎嚼饼的嘴一下停了，脖子伸过半尺：“你小子说真格的？”\n' +
  '3. 叙事与章末收束（消灭碎片回车、自问自答与文艺金句）：\n' +
  '   ❌ 三百两。他看了很久。哪去了？往上送。刀，算是有了鞘。可这鞘里，却还差一个能把账递上去的人。\n' +
  '   ✅ 崔源把炭条灰往靴底一蹭，刚要把纸折进袖里，舱门突然被一脚踹开——赵虎压着嗓子的声音贴着门板响起来：“秀才，别涂了！左舷雾里钻出两条黑船，没挂旗！”';

function systemBase(project) {
  return (
    `你是长篇历史穿越争霸小说《${project.title}》的白金主笔与七月新番级考据总编。` +
    (project.volume ? `当前卷：${project.volume}。` : '') +
    (project.era ? `时代背景：${project.era}。` : '') +
    '\n' +
    STYLE_DNA +
    '\n\n' +
    GOOD_VS_BAD_DEMOS +
    '\n\n【事实与逻辑四条红线（不可违背）】\n' +
    '1. 严格以写作包里的细纲、上一章快照/结尾、人物卡、考据与伏笔为准：不乱造重要新人物，不让未到登场章次/离场/死亡人物提前现身，不越过下一章边界，不提前揭晓未到回收点的伏笔。\n' +
    '2. **权限与利益链分清**：商贾管私债商船、管不到官府内部账；官府旧账归衙门/幕友线，绝不串台。\n' +
    '3. **明牌算账不跳题**：凡考校/对账/拆假账戏，必须写出具体可验算的数字并核平加减（如 4—7 笔真实细目），严禁“报了一串数字”后直接蹦答案；细纲没给的精确数字宁用模糊说法绝不瞎编。\n' +
    '4. **时代与文本纯净**：禁用现代商业/互联网词（公司/集团/股权/CEO/现金流/KPI/抓手/闭环/割韭菜等换成字号/股分/财副/头寸/考成）；严禁天启初年提前出现宽永通宝、郑成功等违时代词；正文严禁混入 Markdown 符号（** / ### / ---）或英文漏词。\n' +
    '\n【九大深层 AI 腔死穴（犯一条即出戏）】\n' +
    '1. **禁碎片回车装酷体**：不要动不动 4—15 字单独换行成段装深沉（如“三百两。\n\n该动刀了。”）；同一动作与因果合成 45—95 字的扎实段落，只在真正需要急促转折时偶用短段。\n' +
    '2. **禁旁白自问自答**：叙述里不要频繁打问号替读者分析局势（“告到谁那儿去？哪去了？怎么办？”）；有疑问就放进人物的试探、顶嘴或具体动作里演出来。\n' +
    '3. **禁 PPT 清单汇报体**：不要用“第一笔…第二笔…第三笔…”或“——死人的工分。——死人的抚恤。”或三段同构排比写流水账，要把信息拆进冲突、翻账、争执和试探里。\n' +
    '4. **禁捧哏问答与无动作台词**：对话占全章 25%—45%，每句都必须直接接茬、带潜台词或冷幽默，并夹带神态、手头小动作或物件反应；绝不连写四五句干巴巴的“多大？”“三百两。”“怎么办？”。\n' +
    '5. **禁无信息量 AI 微操、烂套话与人设标签复读**：禁止堆砌“深吸一口气/眼神一凛/嘴角勾起/空气仿佛凝固/难以言喻/不由自主/赫然/只见/仿佛/似乎/某种”，少用“看了很久/停了停/冷笑了一声/慢慢皱眉/拍了拍手上的灰/把算盘归位”等填充动作；**严禁每章硬套“账本/记账/算盘/这笔账”口号**，主角精于数字与金融靠看穿价差、损耗、利害和底牌自然体现，不用反复自我强调；破折号全章 ≤3 处，“不是…而是…” ≤1 处。\n' +
    '6. **禁天气日历开头 & 文艺金句结尾**：开篇前三句必须直接丢出具体声响、动作冲突、反常物件或带刺的话；章末必须停在突发异变、露馅危机、对峙画面或一句带刺短话上，**绝不写**“刀算是有了鞘、却差递账的人”“一切才刚刚开始”这类文艺总结金句，也别用“吹灯躺下闭眼”软绵绵收场！',
    '7. **禁章末无谓呻吟/心理活动收尾**：事情演完就收，章末必须停在具体动作、突发异变、露馅危机或一句带刺短话上；**严禁在事件收束后再补一句无谓的叹气、感慨、决心、反问或心理独白**（如“他叹了口气”“他心里清楚”“这世道……”“这条路还长”“接下来就看……”“只盼……”之类），也不许每章都用同一种情绪收尾！',
    '8. **禁通篇算账腔/银钱念经**：人物说话要像活人——市井汉子吐槽、官场排场、江湖行话、海上讨生活的粗话衬话荤素都行；**严禁全篇话题只剩“算账、还账、欠账、这笔账、多少两、几成利”**，也不许每段都用“折银几钱、合多少文、划不划算”开头，读着像账房先生的流水账！数字只在关键处亮一两次（报价、拆穿、立约），其余靠场景、动作、对话和气势推进；主角精于算计要藏在他看穿价差、抓别人话柄、不动声色布局里，**不能靠满篇银钱话硬堆**。',
    '9. **禁每章清点资产清单**：主角身上有多少银子、铜钱、碎银、当票、算盘、账簿、家底还剩几文，**不要每章都拉一张清单报一遍**；只在剧情真正要用金钱时提一句（掏钱、还债、被搜身、谈条件），其余时候大差不差、前后不差太多即可。**严禁每章开头或结尾机械重复“身家几何、剩几两几钱、欠谁多少”的打卡式盘点**，读着像账本封面。'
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
    const planHash = sha1Short(`p8|${chDoc.title}|${chDoc.outline || chDoc.summary || ''}|${prevSig}|${withLib ? 'full' : 'compact'}`);

    if (!body.force && !extra && chDoc.writingPlan && chDoc.writingPlanHash === planHash) {
      const dataQuick = await loadProjectData(p._id);
      const { memoryMeta } = buildChapterPack(p.toJSON(), dataQuick, { chapterId });
      return res.json({
        plan: chDoc.writingPlan,
        cached: true,
        chapterId,
        memoryMeta,
      });
    }

    const data = await loadProjectData(p._id);
    const chapters = data.chapters;
    const chIdx = chapters.findIndex((c) => c.id === chapterId);
    const prevCh = chIdx > 0 ? chapters[chIdx - 1] : null;
    const nextCh = chIdx >= 0 && chIdx < chapters.length - 1 ? chapters[chIdx + 1] : null;

    const mods = { ...DEFAULT_MODS, chapterBody: false, library: withLib };
    const sources = summarizeSources(data, mods);

    // 默认用紧凑「章节写作包」（含总纲切片 + 三层长记忆 + BM25 跨章原文召回 + 时序账本 + 出场人物卡）
    const builtPack = buildChapterPack(p.toJSON(), data, { chapterId, extraText: extra });
    const ctx = withLib
      ? buildContextText(p.toJSON(), data, { chapterId, mods })
      : renderPackText(builtPack);
    const memoryMeta = builtPack.memoryMeta;
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    const existingBody = String(chDoc.content || '').trim();
    const taskBlock =
      `【任务：制定本章「高能戏剧分镜脚本」（让读者停不下来的导演调度表，绝不是流水账大纲扩写）】\n` +
      `当前章节：${chDoc.title}（第 ${chIdx + 1} / ${chapters.length} 章，当前已写 ${countWords(existingBody)} 字）\n` +
      `本章细纲：\n${chDoc.outline || chDoc.summary || '（暂无细纲，请依据上一章结尾与下一章边界拟定）'}\n` +
      (existingBody
        ? `\n本章已有草稿节选（指出草稿哪里平淡/AI味重、思路怎么改活，不要照抄草稿）：\n<<<已有草稿>>>\n${existingBody.slice(0, 1200)}\n<<<结束>>>\n`
        : '') +
      (extra ? `\n作者特别要求（必须体现进脚本）：\n${extra}\n` : '') +
      `\n请严格依据「章节写作包」里的本章细纲、上一章结尾原文、出场人物卡与相关设定，输出一份可直接照着写出 3000—4500 字精彩正文的【戏剧分镜脚本】（650—950 字，纯文本；不增添细纲与写作包里没有的关键新人物或新设定）：\n` +
      `一、核心读点与情绪线（2 句话定调）：本章凭什么抓人（算账打脸 / 利益试探 / 绝境损招 / 暗战反杀 / 底层护短反差）？情绪怎么从开场压抑或疑点，一路推到反转、暗爽或骤然拉紧？\n` +
      `二、开篇第一拍（3秒入戏）：写明第一段从什么具体声响、突发动作、反常物件或带刺的话切入（严禁报日期天气起手！）。\n` +
      `三、硬事实与数字锁死（4—5 条）：①时间/地点/倒计时；②银钱与换算（严格照抄写作包已有数字，绝不新造零碎数字）；③权限与利益链边界（商官分线，防串台）；④若本章有算账/对账/拆假账，提前写死逐笔题目数字与验算等式；⑤关键人物当前状态与“谁知道什么”。\n` +
      `四、两幕核心大戏调度（不要切碎成四段小流水账！用上下两幕把戏演透、冲突拉满）：\n` +
      `  【上幕｜入戏起势与摩擦拉扯（约占全章前半）】地点·时间：\n` +
      `    · 谁要办成什么事 vs 对手/配角的真实私心与阻挠手段（配角绝不能当只会问“多大/怎么办”的捧哏！写出他怎么敷衍、占便宜、拿捏或反咬）：\n` +
      `    · 交锋节拍（压/疑 → 顶回/试探 → 反将一军/露马脚 → 现场反应）：\n` +
      `    · 必写的烟火物件与一句带潜台词/冷幽默反差的活对白：\n` +
      `    · 中场转折落点（上幕停在哪个突发状况、新消息或新账目上）：\n` +
      `  【下幕｜升级反转与落子收束（约占全章后半）】地点·时间：\n` +
      `    · 矛盾升级点与主角的破局手筋（明账暗账/信息差/规则压人/利益捆绑）：\n` +
      `    · 对手破防或局势反转的具体反应与市井细节：\n` +
      `    · 必写的一处土味妙喻或护短/自肥反差笑点：\n` +
      `五、章末活钩子：必须落在本章细纲预定的收束上——写出具体画面、突发异变、露馅危机或一句带刺短话（严禁“刀有了鞘/一切才刚开始”类文艺金句，严禁吹灯躺下收尾，也不要每章结尾都机械重复“翻黑账簿/点朱/攥算盘”）；事件落定即收，严禁在章末再补一句无谓的叹气、感慨或心理活动。\n` +
      `直接输出上述五部分纯文本，不要客套话，不要 markdown 标题符号。`;

    const ctxLabel = withLib ? '全库资料与长期记忆（全量上下文）' : '章节写作包（仅本章所需）';
    // 前缀稳定：systemBase + 写作约定 + 写作包放前面一字不动，字数统计与用户任务块都放末尾 → 命中模型前缀缓存
    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## ${ctxLabel}\n${ctx}\n（以上写作包约 ${countWords(ctx)} 字）`;
    const out = await chat({
      model: aiModels().plan,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: taskBlock },
      ],
      temperature: 0.7,
      maxTokens: 2800,
      // 分镜脚本属结构化任务：关闭 V4 思考模式，避免 3400+ 思考 token 把 120s 超时顶爆（实测开思考需 113s）
      disableThinking: true,
      timeoutMs: 120000,
    });

    const plan = out.content.trim();
    chDoc.writingPlan = plan;
    chDoc.writingPlanHash = planHash;
    // 只改写作思路（不进写作包）：跳过数据缓存失效，随后 /ai/write 可直接命中缓存，省一次 4—6 秒的 Atlas 全量加载
    chDoc.$locals.skipDataRev = true;
    await chDoc.save();

    res.json({
      plan,
      cached: false,
      chapterId,
      usage: out.usage,
      model: out.model,
      contextWords: countWords(ctx),
      sources,
      memoryMeta,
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

    // 1) 上下文包：fromSummary / continue / polish / dramatize 默认用紧凑「章节写作包」；
    //    只有显式 withLibrary=true（或 check/free 任务）才附带全库原文。
    const rawMods = Array.isArray(body.mods) ? body.mods.join(',') : body.mods;
    const mods = rawMods ? parseMods(rawMods) : { ...DEFAULT_MODS };
    mods.chapterBody = false;
    if (body.withLibrary === false) mods.library = false;
    const useFull = body.withLibrary === true || body.fullContext === true || !['fromSummary', 'continue', 'polish', 'dramatize'].includes(task);
    if (body.withLibrary === true) mods.library = true;
    const rehearsalScript = String(body.rehearsalScript || '').trim().slice(0, 3200);
    const stylePresetObj = getStylePreset(body.stylePreset);
    const extraQuery = [
      String(body.instruction || '').trim(),
      String(body.writingPlan !== undefined ? body.writingPlan : (ch && ch.writingPlan) || '').trim(),
      rehearsalScript.slice(0, 800),
    ]
      .filter(Boolean)
      .join('\n');
    const builtPack = buildChapterPack(p.toJSON(), data, {
      chapterId: ch ? ch.id : '',
      extraText: extraQuery,
    });
    const ctx = useFull
      ? buildContextText(p.toJSON(), data, { chapterId: ch ? ch.id : '', mods })
      : renderPackText(builtPack);
    const memoryMeta = builtPack.memoryMeta;
    const sources = summarizeSources(data, mods);

    const content = ch ? String(ch.content || '') : '';
    const selection = String(body.selection || '');
    const instruction = String(body.instruction || '').trim();
    const writingPlan = String(body.writingPlan !== undefined ? body.writingPlan : (ch && ch.writingPlan) || '').trim();
    const defaultWords = task === 'fromSummary' ? 2800 : 1000;
    const targetWords = Math.min(6000, Math.max(200, Number(body.targetWords) || defaultWords));
    // 写作节奏模式：twoPart（推荐，两幕连贯大戏）/ singlePass（一气呵成单遍）/ scenes（精细4场）
    const writeMode =
      body.singlePass === true || body.writeMode === 'singlePass'
        ? 'singlePass'
        : body.writeMode === 'scenes'
        ? 'scenes'
        : 'twoPart';

    // 如果前端修改了写作思路，顺手持久化保存回章节
    if (ch && body.writingPlan !== undefined && writingPlan !== String(ch.writingPlan || '').trim()) {
      Chapter.updateOne({ _id: ch.id, projectId: p._id }, { $set: { writingPlan } }).catch(() => {});
    }

    // 2) 写作约定
    const conventions = data.memory
      .filter((m) => m.type === '写作约定')
      .map((m) => `### ${m.title}\n${m.content}`)
      .join('\n\n');

    // 3) 任务块
    let taskBlock = '';
    let temperature = 0.85;
    let maxTokens = 2400;
    const styleProfile = buildStyleProfile(data.chapters, { excludeId: ch ? ch.id : '' });

    if (task === 'continue') {
      const tail = content.length > 8000 ? content.slice(-8000) : content;
      taskBlock =
        `【任务：按戏剧脚本续写下一段大戏（约 ${targetWords} 字，写透这一幕摩擦，不要草草收全章）】\n章节：${ch ? ch.title : '（未指定）'}\n` +
        `已写正文${tail ? `（已写 ${countWords(content)} 字，以下为${content.length > 8000 ? '末尾' : '全文'}）` : '（本章尚未落笔，请按开篇第一拍直接入戏）'}：\n` +
        `<<<正文开始>>>\n${tail || '（空）'}\n<<<正文结束>>>\n` +
        (ch && (ch.outline || ch.summary) ? `\n本章细纲：\n${ch.outline || ch.summary}\n` : '') +
        (writingPlan ? `\n本章戏剧脚本（已完成部分绝不重复）：\n${writingPlan}\n` : '') +
        `\n【续写要求】\n` +
        `1. 把当前这一幕演活：主角想拿什么 vs 对手/配角带着私心怎么拦、怎么敷衍、怎么反咬，走出“压/疑 → 顶回/试探 → 反将/反转”的拍子。\n` +
        `2. 对白占本段 30% 左右，句句接茬、带动作与神态反应，消灭干瘪的捧哏一问一答；可穿插晚明市井损话、土味妙喻和吃食器物烟火。\n` +
        `3. 同一动作因果合成 45—95 字的扎实段落，与短促动作段错落交错；严禁碎片回车装酷、严禁旁白自问自答、严禁 PPT 排比汇报。\n` +
        `4. 钱数、期限、时辰、人物已知信息严格接住上文；结尾停在具体的动作、异变或带刺短话上，不要总结升华。\n` +
        `直接输出纯小说正文，段间空行，不要标题、编号或 Markdown。` +
        (instruction ? `\n作者额外要求（最高优先级）：${instruction}` : '');
      temperature = 0.9;
      maxTokens = Math.min(8192, Math.max(2600, Math.round(targetWords * 2.2)));
    } else if (task === 'fromSummary') {
      const hasDraft = !!content.trim();
      const minWords = Math.max(2400, targetWords - 200);
      const maxWords = targetWords + 250;
      const draftBlock = hasDraft
        ? `\n本章当前已有正文草稿（共 ${countWords(content)} 字，保留其中合理桥段与硬事实，在此基础上脱去 AI 腔、强化博弈与烟火气，扩写完善成完整一章）：\n<<<已有草稿开始>>>\n${content.slice(0, 8000)}\n<<<已有草稿结束>>>\n`
        : '';
      taskBlock =
        `【任务：一气呵成写完整章（目标：${minWords}—${maxWords} 汉字）】\n` +
        `章节：${ch ? ch.title : '（未指定）'}\n` +
        `本章细纲：\n${(ch && (ch.outline || ch.summary)) || '（无细纲，请严格按章节写作包里的上一章结尾与下一章边界推进本章）'}\n` +
        (writingPlan ? `\n本章戏剧脚本（按它的开篇第一拍、两幕核心交锋与章末活钩子展开）：\n${writingPlan}\n` : '') +
        draftBlock +
        `\n【成稿铁律】\n` +
        `1. **前三句直接入戏**：从具体声响、冲突动作、反常物件或带刺的话切入，严禁天气日历流水账开头。\n` +
        `2. **写活交锋与私心**：每个配角都有自己的算盘、怯懦、油滑或贪念，绝不写只会捧哏发问的工具人；把算账、查线索、谈条件全拆进有来有回的博弈和冷幽默反差里（凡算账必须给具体可验算数字并附物价参照）。\n` +
        `3. **段落扎实、呼吸错落**：同一动作与反应合写进 45—95 字的自然段，与脆利落的对话/动作短段交错；严禁碎片回车装酷体、严禁旁白自问自答、严禁 PPT 清单汇报、严禁无信息量 AI 动作复读。\n` +
        `4. **烟火与土味质感**：多写晚明市井吃食、气味、声响、物件触感与接地气的土味比方；参考写作包「文风标杆切片」的对话接茬与节奏手感（绝不照抄其句子、人名和情节）。\n` +
        `5. **章末活钩子**：落在本章细纲写明的收束点上（具体异变、露馅危机、对峙画面或带刺短话），严禁文艺金句总结或吹灯躺下收尾，也不得在收束后再补一句无谓的叹气、感慨或心理活动。\n` +
        `6. 格式纯净：直接输出纯小说正文，段间空行，不要任何标题、序号、分隔线或 Markdown。` +
        (instruction ? `\n\n【作者特别要求（最高优先级，务必落实）】\n${instruction}` : '');
      temperature = 0.9;
      maxTokens = Math.min(8192, Math.max(5800, Math.round(targetWords * 2.4)));
    } else if (task === 'dramatize') {
      const src = selection || content;
      if (!src.trim()) throw new HttpError(400, '没有可精修的正文：请先在写作台写一些内容');
      const clipped = src.length > 12000 ? src.slice(0, 12000) : src;
      const afBefore = detectAiFlavor(clipped, styleProfile);
      const engBefore = detectEngagement(clipped);
      taskBlock =
        `【任务：脱 AI 腔 + 注入活人感与阅读趣味（深度戏剧重塑）】\n` +
        `原稿当前体检：\n${formatAiFlavor(afBefore)}\n${formatEngagement(engBefore)}\n\n` +
        `下面是待改造的原稿${selection ? '（章节节选）' : '（整章正文）'}：\n` +
        `<<<原文开始>>>\n${clipped}\n<<<原文结束>>>\n\n` +
        `请严格保留原稿的全部核心事件、先后因果、所有银钱/日期/人物状态等硬事实，但**彻底脱胎换骨地重塑写戏方式与语言节奏**：\n` +
        `1. **合并碎片回车、消灭 PPT 汇报**：把装酷的 4—15 字碎独段和“——要点”“第一笔/第二笔”整合成 45—95 字的扎实场景段落，长短错落有呼吸感。\n` +
        `2. **斩断旁白自问自答与主角独角戏**：凡是主角一个人闷头自问自答/心里列提纲的地方，改成与在场人物的试探交锋、偷听、翻检物件或有阻力的行动。\n` +
        `3. **救活配角与捧哏对白**：把“多大？/那怎么办？”式工具人问答改写成带各自私心、小动作、迟疑、嘴硬或损话的活人拉扯，对话夹带神态与手头物件动作，补出 2—3 处自然冷幽默反差或晚明土味比方。\n` +
        `4. **改活开篇与章末活钩子**：若开头在报日期天气，改成具体声响/异动/物件入戏；若结尾是文艺金句总结（如“刀有了鞘…”）、软绵绵吹灯睡觉，或事件结束后多补一句叹气/感慨/心理独白，一律删净，改成具体异变、突发打断或带刺短话，让人立刻想点下一章。\n` +
        `5. **绝不缩水删剧情**：字数保持在原文 92%—115% 左右；参考写作包「文风标杆切片」的手感（绝不抄句子）。直接输出改好后的完整纯正文，不要标题、分隔线或解释。` +
        (instruction ? `\n\n作者额外要求（最高优先级）：${instruction}` : '');
      temperature = 0.86;
      maxTokens = Math.min(8192, Math.max(3200, Math.round(countWords(clipped) * 2.3) + 400));
    } else if (task === 'polish') {
      const src = selection || content;
      if (!src.trim()) throw new HttpError(400, '没有可润色的正文：请先在写作台写一些内容');
      const clipped = src.length > 12000 ? src.slice(0, 12000) : src;
      const afBefore = detectAiFlavor(clipped, styleProfile);
      const engBefore = detectEngagement(clipped);
      taskBlock =
        `【任务：精细润色去 AI 味（不动情节与数字，专修腔调、节奏与烟火质感）】\n` +
        `当前扫描提示：\n${formatAiFlavor(afBefore)}\n${formatEngagement(engBefore)}\n\n` +
        `待润色文字${selection ? '（章节节选）' : '（整章正文）'}：\n` +
        `<<<原文开始>>>\n${clipped}\n<<<原文结束>>>\n\n` +
        `请按「七月新番之严谨 × 榴弹怕水之冷幽默鲜活 × 贼道三痴之市井烟火」精修：\n` +
        `1. 针对上方扫描指出的病灶逐项消除：合并装酷碎片短段、改掉旁白自问自答与破折号清单、清掉 AI 套话与无信息量动作复读（看了很久/停了停/冷笑了一声/把算盘归位）；\n` +
        `2. 保留并打磨接地气的晚明土味比方与市井损话，只换掉酸腐 AI 烂喻和空泛心理词；\n` +
        `3. 干瘪一问一答的对话补进神态、小动作与潜台词；若章末在总结升华、发文艺金句或补无谓的叹气/心理活动，改成具体动作、异变或带刺短话；\n` +
        `4. 严禁改变情节、金额、日期、人物状态与字数量级（≥原文 90%）。直接输出润色后的纯正文，不要解释或标题。` +
        (instruction ? `\n额外要求：${instruction}` : '');
      temperature = 0.8;
      maxTokens = Math.min(8192, Math.round(countWords(clipped) * 2.2) + 400);
    } else if (task === 'check') {
      const bodyText = content.length > 10000 ? content.slice(0, 10000) : content;
      const subject = bodyText || (ch && ch.summary) || '（空）';
      const afCheck = bodyText ? detectAiFlavor(bodyText, styleProfile) : null;
      const engCheck = bodyText ? detectEngagement(bodyText) : null;
      taskBlock =
        `【任务：全库一致性、深层 AI 味与阅读趣味诊断】\n请严格对照上下文包里的资料，检查本章${bodyText ? '已写正文' : '细纲（正文尚未写）'}：\n` +
        (afCheck ? `代码预体检：\n${formatAiFlavor(afCheck)}\n${formatEngagement(engCheck)}\n\n` : '') +
        `<<<待检查内容开始>>>\n${subject}\n<<<待检查内容结束>>>\n\n` +
        `输出一份毒舌直白的主编体检报告（不重写正文，绝不夸彩虹屁），按序列出：\n` +
        `1）深层 AI 腔病灶（碎片回车/旁白自问自答/PPT排比/捧哏对白/文艺金句结尾/套话，原句 → 改法）；\n` +
        `2）为什么不够好看 / 枯燥点诊断（哪段缺对抗与配角私心、哪段干瘪像流水账、怎么加反差幽默或烟火细节能立刻变活）；\n` +
        `3）现代词或明清官职/物价/年代穿帮（原句 → 替换建议）；\n` +
        `4）人设、权限链、算账数字与时间线/伏笔衔接隐患。\n` +
        `某项无问题就写“无”。全文控制在 750 字内，直接输出报告。` +
        (instruction ? `\n额外要求：${instruction}` : '');
      temperature = 0.35;
      maxTokens = 1600;
    } else {
      taskBlock =
        `【任务：按作者指令协助】\n当前章节：${ch ? ch.title : '（未指定）'}\n` +
        (ch && (ch.outline || ch.summary) ? `本章细纲/摘要：${ch.outline || ch.summary}\n` : '') +
        (writingPlan ? `本章戏剧脚本：\n${writingPlan}\n` : '') +
        (content ? `\n本章已写正文（节选）：\n<<<正文开始>>>\n${content.slice(-4000)}\n<<<正文结束>>>\n` : '') +
        `\n作者指令：${instruction || '请基于全库大纲、人物、世界观与本章细纲，给出本章接下来的 3 个更有戏剧冲突与趣味的情节方案（每个 90 字内），标出各自冲突、冷幽默反差及对伏笔的影响。'}`;
      temperature = 0.88;
      maxTokens = 2800;
    }

    const ctxLabel = useFull ? '全库资料与长期记忆（全量上下文）' : '章节写作包（仅本章所需）';
    const rehearsalAnchor = rehearsalScript
      ? `\n\n## 🎭 戏台排演定稿（核心对手戏火花锚点：必须把其中的人物私心、机锋对白、小动作与反差张力自然融进正文，绝不改回干巴巴汇报！）\n<<<排演脚本开始>>>\n${rehearsalScript}\n<<<排演脚本结束>>>`
      : '';
    // 前缀稳定：systemBase + 写作约定 + 写作包与 /ai/plan 完全同前缀，风格预设与排演锚点追加在末尾 → plan→两幕 write 可命中 DeepSeek 前缀缓存
    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions}\n\n## ${ctxLabel}\n${ctx}\n（以上写作包约 ${countWords(ctx)} 字）${stylePresetObj.prompt}${rehearsalAnchor}`;
    const autoReview = body.autoReview !== false && ['fromSummary', 'continue', 'polish', 'dramatize'].includes(task);
    const writeCtxForReview = useFull ? builtWrite.text : ctx;

    // 通用收尾：代码硬校验 + 双维度（AI味 + 阅读趣味）定向注活气精修 + 低温度审稿门禁 + 外科修稿
    async function finalizeWithGate(rawText, usageAcc) {
      let text = String(rawText || '').trim();
      const lintBefore = runDeterministicLint(text);
      let aiFlavor = text ? detectAiFlavor(text, styleProfile) : null;
      let engagement = text ? detectEngagement(text) : null;
      let repaired = false;
      if (!autoReview || !text) {
        return { content: text, lint: lintBefore, review: null, repaired: false, aiFlavor, engagement };
      }
      // 仅当真正命中结构性 AI 味或阅读趣味偏低时，才定向做一轮「脱AI注活气」手术（绝不误伤已写活的好章！）
      const needFlavorRescue =
        task !== 'dramatize' &&
        aiFlavor &&
        engagement &&
        (aiFlavor.score < 85 || aiFlavor.highCount > 0 || engagement.score < 74);
      if (needFlavorRescue) {
        try {
          const aiFixTask =
            `【任务：定向脱 AI 腔 + 注入活人感（只改下方体检抓出的病灶，绝不把鲜活好段改干瘪）】\n` +
            `当前初稿体检报告：\n${formatAiFlavor(aiFlavor)}\n${formatEngagement(engagement)}\n\n` +
            `改稿要求：\n` +
            `1. 针对上方列出的每一条病灶动刀：合并装酷碎片短段为 45—95 字扎实段；删掉旁白自问自答和“——”提纲段；把捧哏一问一答改成带配角私心、动作与潜台词的活对白；清掉复读的 AI 微操和酸腐烂喻；\n` +
            `2. 若开头像天气日历，改成具体声响/异动/物件入戏；若结尾是文艺金句总结或吹灯闭眼，改成具体异变、露馅危机或带刺短话；\n` +
            `3. 保留并放大晚明市井烟火与冷幽默反差，绝不删情节、不改金额/日期/人物状态，字数保持在原文 92% 以上。\n` +
            `原文：\n<<<原文开始>>>\n${text.slice(0, 12000)}\n<<<原文结束>>>\n` +
            `直接输出改好后的完整纯正文，段间空行，不要任何解释。`;
          const fixedOut = await chat({
            model: aiModels().write,
            messages: [
              { role: 'system', content: system + '\n\n【本轮额外身份：脱 AI 腔与戏剧增色主编】严守全部硬事实与剧情顺序，专治结构性 AI 味与干瘪流水账，让人物说人话、有火花。' },
              { role: 'user', content: aiFixTask },
            ],
            temperature: 0.82,
            frequencyPenalty: 0.25,
            presencePenalty: 0.2,
            maxTokens: Math.min(8192, Math.max(2600, Math.round(countWords(text) * 2.2) + 400)),
            timeoutMs: 240000,
          });
          const fixedText = String(fixedOut.content || '').trim();
          if (fixedOut.usage) {
            for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usageAcc[k] += Number(fixedOut.usage[k] || 0);
          }
          if (fixedText && countWords(fixedText) >= countWords(text) * 0.85) {
            const nextAf = detectAiFlavor(fixedText, styleProfile);
            const nextEng = detectEngagement(fixedText);
            // 只有改后综合分确实提升才采纳，防止越改越干！
            if (nextAf.score + nextEng.score >= aiFlavor.score + engagement.score) {
              text = fixedText;
              aiFlavor = nextAf;
              engagement = nextEng;
              repaired = true;
            }
          }
        } catch (e) {
          // 定向精修失败不阻断，继续走审稿门禁
        }
      }
      const lintBeforeReview = runDeterministicLint(text);
      let review = null;
      try {
        review = await reviewChapterDraft({
          project: p.toJSON(),
          ch,
          writeContext: writeCtxForReview,
          plan: writingPlan,
          draft: text,
          lintReport: lintBeforeReview,
          aiFlavorReport: aiFlavor,
          engagementReport: engagement,
        });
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
      engagement = text ? detectEngagement(text) : engagement;
      return { content: text, lint: repaired && review && review.lintAfter ? review.lintAfter : lintBeforeReview, review, repaired, aiFlavor, engagement };
    }

    // ---- 从零写整章（fromSummary 且本章无草稿）：默认「两幕连贯精写」（52% + 48%，1次交接卡）；亦支持「精细分场(scenes)」或「一气呵成(singlePass)」 ----
    const oneScene = body.sceneTotal !== undefined && body.sceneIndex !== undefined
      ? { total: Math.max(1, Math.min(6, Number(body.sceneTotal) || 4)), index: Math.max(0, Math.min(5, Number(body.sceneIndex) || 0)) }
      : null;
    if (task === 'fromSummary' && (!content.trim() || oneScene) && writeMode !== 'singlePass') {
      const weightsTwo = [0.52, 0.48];
      const weightsFour = targetWords >= 2200 ? [0.22, 0.3, 0.3, 0.18] : [0.34, 0.36, 0.3];
      const baseWeights = writeMode === 'scenes' ? weightsFour : weightsTwo;
      const sceneCount = oneScene ? oneScene.total : baseWeights.length;
      const weights = sceneCount === baseWeights.length ? baseWeights : Array.from({ length: sceneCount }, () => 1 / sceneCount);
      const isTwoPart = sceneCount === 2 && !oneScene;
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
        const lo = Math.max(400, goal - 140);
        const hi = goal + 180;
        const soFar = parts.join('\n\n');
        const isFirst = i === 0;
        const isLast = i === sceneCount - 1;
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
        const actTitle = isTwoPart
          ? i === 0
            ? '上幕（入戏起势与核心拉扯）'
            : '下幕（升级反转与章末活钩子）'
          : `第 ${i + 1} / ${sceneCount} 场`;
        const sceneTask =
          `【任务：写完整章 · ${actTitle}】\n` +
          `章节：${ch ? ch.title : '（未指定）'}\n` +
          `本章细纲：\n${(ch && (ch.outline || ch.summary)) || '（无细纲）'}\n` +
          (writingPlan ? `\n本章戏剧脚本（按对应幕次展开）：\n${writingPlan}\n` : '') +
          bridgeBlock +
          (soFar
            ? `\n本章已写正文（已写 ${countWords(soFar)} 字；必须紧接最后一句无缝往下写，严禁重复、概括或回头重启已写场景）：\n<<<已写正文开始>>>\n${soFar}\n<<<已写正文结束>>>\n`
            : `\n（本章尚未落笔，从第一句直接开写。）\n`) +
          `\n【本段写作要求（目标 ${lo}—${hi} 字）】\n` +
          (isFirst
            ? `1. **前三句直接入戏**：从具体声响、冲突动作、反常物件或带刺的话切入，严禁日期天气流水账开篇。\n`
            : `1. **无缝衔接、陡然加压**：紧接上段交接卡的物理位置、物件与最后一句往下推，严禁重写开场或重复交接卡里已禁止的动作。\n`) +
          `2. **写活交锋与私心**：每个配角都有自己的算盘、贪心、怯懦或嘴硬，绝不写只会问“多大/那怎么办”的捧哏工具人！把算账、查账、讨价还价拆进有来有回的博弈、信息差和冷幽默反差里。\n` +
          `3. **段落扎实有呼吸**：同一动作因果合成 45—95 字的自然段，与脆利落的对话/动作短段交错；对话占 25%—45% 且夹带神态小动作。**严禁**碎片回车装酷段、**严禁**旁白自问自答、**严禁** PPT 清单排比、**严禁**复读“看了很久/停了停/冷笑了一声/归位算盘”。鼓励接地气的晚明土味比方，禁用酸腐 AI 烂喻。\n` +
          `4. **硬事实零漂移**：钱数、物价、期限、时辰、权限边界与人物已知信息严格对齐细纲、交接卡与写作包；算账戏必须给出真实可验算数字并附生活参照物。\n` +
          (isLast
            ? `5. **章末活钩子**：落在本章细纲写明的收束点上（突发异变、露馅危机、对峙画面或带刺短话），自然截住；严禁文艺金句总结（如“刀算是有了鞘…”“一切才刚开始”），严禁吹灯睡觉收尾，也不得补一句无谓的叹气、感慨或心理活动。\n`
            : `5. **中场留势**：停在一个具体的冲突升级点、意外消息或反常细节上，把后半幕高潮留给下一段，绝不提前收全章。\n`) +
          `6. 格式纯净：直接输出小说正文，段间空行，不要标题、场次编号、分隔线（---）或 Markdown。` +
          (instruction ? `\n\n作者特别要求（最高优先级）：\n${instruction}` : '');
        const out = await chat({
          model: aiModels().write,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: sceneTask },
          ],
          temperature: 0.9,
          frequencyPenalty: 0.28,
          presencePenalty: 0.22,
          maxTokens: Math.min(4800, Math.max(1200, Math.round(goal * 1.75) + 200)),
          timeoutMs: 240000,
        });
        const text = String(out.content || '').trim();
        if (!text) throw new HttpError(502, `AI ${actTitle} 没有返回内容，请重试`);
        parts.push(text);
        if (out.usage) {
          for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usage[k] += Number(out.usage[k] || 0);
        }
        model = out.model || model;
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
        ? {
            content: joined,
            lint: runDeterministicLint(joined),
            review: null,
            repaired: false,
            aiFlavor: joined ? detectAiFlavor(joined, styleProfile) : null,
            engagement: joined ? detectEngagement(joined) : null,
          }
        : await finalizeWithGate(joined, usage);
      return res.json({
        content: gated.content,
        usage,
        model,
        task,
        writeMode,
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
        engagement: gated.engagement,
        memoryMeta,
        stylePreset: stylePresetObj.id,
        contextMode: useFull ? 'full' : 'compact',
      });
    }

    // 专门模式：task='free' 且 body.aiFlavor==='rewrite' → 兼容旧接口纯去AI味重写
    const aiFlavorRewrite = body.aiFlavor === 'rewrite' && (task === 'polish' || task === 'free') && (selection || content).trim();
    if (aiFlavorRewrite) {
      const src = (selection || content).trim().slice(0, 12000);
      const nowLint = runDeterministicLint(src);
      const before = detectAiFlavor(src, styleProfile);
      const engBefore = detectEngagement(src);
      const rewriteTask = (taskBlock || '') +
        `\n\n【额外要求：脱 AI 腔 + 提趣味重写】原稿体检：\n${formatAiFlavor(before)}\n${formatEngagement(engBefore)}\n请逐项消除上述病灶，保住全部情节/数字/人物状态/对话因果与字数（≥原文 88%），参考写作包「文风标杆切片」的手感，直接输出改好的完整纯正文。`;
      const out = await chat({
        model: aiModels().write,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: rewriteTask },
        ],
        temperature: 0.82,
        frequencyPenalty: 0.25,
        presencePenalty: 0.2,
        maxTokens: Math.min(8192, Math.max(2600, Math.round(countWords(src) * 2.2) + 400)),
        timeoutMs: 240000,
      });
      const usage = {
        prompt_tokens: Number((out.usage && out.usage.prompt_tokens) || 0),
        completion_tokens: Number((out.usage && out.usage.completion_tokens) || 0),
        total_tokens: Number((out.usage && out.usage.total_tokens) || 0),
      };
      const fixedText = String(out.content || '').trim();
      const after = fixedText ? detectAiFlavor(fixedText, styleProfile) : null;
      const engAfter = fixedText ? detectEngagement(fixedText) : null;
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
        engagement: engAfter,
        engagementBefore: engBefore,
        contextMode: useFull ? 'full' : 'compact',
      });
    }

    const isProseTask = ['fromSummary', 'continue', 'polish', 'dramatize'].includes(task);
    const beforeAf = task === 'dramatize' || task === 'polish' ? detectAiFlavor((selection || content).trim(), styleProfile) : null;
    const beforeEng = task === 'dramatize' || task === 'polish' ? detectEngagement((selection || content).trim()) : null;
    const out = await chat({
      model: isProseTask ? aiModels().write : aiModels().chat,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: taskBlock },
      ],
      temperature,
      frequencyPenalty: isProseTask ? 0.28 : 0,
      presencePenalty: isProseTask ? 0.22 : 0,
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
      writeMode: task === 'fromSummary' ? writeMode : undefined,
      chapterId: ch ? ch.id : '',
      contextWords: countWords(ctx),
      sources,
      lint: gated.lint,
      review: gated.review,
      repaired: gated.repaired,
      aiFlavor: gated.aiFlavor,
      aiFlavorBefore: beforeAf,
      engagement: gated.engagement,
      engagementBefore: beforeEng,
      memoryMeta,
      stylePreset: stylePresetObj.id,
      contextMode: useFull ? 'full' : 'compact',
    });
  })
);

/* ================================================================
 * 🎭 戏台排演（先演带私心的活人对手戏，再一键融进正文/写整章）
 *   POST /api/projects/:pid/ai/rehearse
 *   body: { chapterId, opponent?, conflictSeed?, stylePreset?, history?, directorNote? }
 * ================================================================ */
aiProjectRouter.post(
  '/ai/rehearse',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const chapterId = String(body.chapterId || '');
    if (!chapterId) throw new HttpError(400, '缺少 chapterId');
    const data = await loadProjectData(p._id);
    const ch = data.chapters.find((c) => c.id === chapterId);
    if (!ch) throw new HttpError(404, '章节不存在');

    const opponent = String(body.opponent || '').trim().slice(0, 80);
    const conflictSeed = String(body.conflictSeed || '').trim().slice(0, 400);
    const directorNote = String(body.directorNote || '').trim().slice(0, 400);
    const prevScript = String(body.prevScript || '').trim().slice(0, 3200);
    const stylePresetObj = getStylePreset(body.stylePreset);

    const extra = [opponent, conflictSeed, directorNote].filter(Boolean).join('\n');
    const pack = buildChapterPack(p.toJSON(), data, { chapterId, extraText: extra });
    const writeCtx = renderPackText(pack);
    const { memoryMeta } = pack;

    const system =
      `${systemBase(p)}\n\n${stylePresetObj.prompt}\n\n` +
      '## 当前模式：🎭 戏台排演（先排活人对手戏，彻底消灭捧哏 NPC 与 AI 流水账）\n' +
      '- 你现在是顶级的晚明话本编剧兼排演导演。任务：不写大段枯燥旁白，直接把本章最核心的一场**人物正面交锋**演出来（约 600—950 字）！\n' +
      '- 铁律：① 对手/配角必须**有自己的贪心、油滑、怯懦、小算盘或靠山**，绝不顺着主角说话，绝不当问“多大/怎么办”的捧哏！\n' +
      '  ② 走完完整博弈拍子：先试探/压迫 → 对手装傻、敷衍、占便宜或反咬 → 主角亮出具体数字/物件/规则或一句冷幽默损话反将一军 → 对手神态破防或局势翻盘。\n' +
      '  ③ 对白占 55%—70%，每句对话前后必须夹带极具体的动作、手头物件、市井声音或神态细节（算珠、茶盏、鞋底泥、眼角余光），禁止任何抽象心理词、禁止自问自答、禁止文艺金句总结！\n' +
      '  ④ 严格遵守写作包里的硬事实、银钱数额、人物已知信息与称谓，可直接无缝融进章节正文。\n\n' +
      `## 章节写作包（含长记忆与跨章原文召回）\n${writeCtx}`;

    const userPrompt = prevScript
      ? `【上一轮排演稿】\n<<<上一轮排演>>>\n${prevScript}\n<<<结束>>>\n\n` +
        `【导演新一轮微调要求】\n${directorNote || '把对手写得再油滑/难缠一点，加一处市井冷幽默反差，让对话更带刺！'}\n\n` +
        '请按导演要求重排或续排这场对手戏（600—950 字纯小说场景段，可直接落入正文，不要剧本冒号格式、不要解释）。'
      : `章节：${ch.title}\n` +
        `本章细纲：\n${ch.outline || ch.summary || '（按上一章结尾推进）'}\n` +
        (opponent ? `指定对手/主要配角：${opponent}\n` : '（请自动从本章细纲/出场人物卡里挑出最该和主角正面摩擦的 1—2 个核心对手/配角）\n') +
        (conflictSeed ? `本场冲突引子：${conflictSeed}\n` : '') +
        (directorNote ? `导演额外要求：${directorNote}\n` : '') +
        '\n请直接写出这场 600—950 字的高张力活人对手戏（直接用纯小说段落与引号对白，不要“崔源：”这种剧本格式，不要标题或说明）。';

    const out = await chat({
      model: aiModels().write,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.92,
      frequencyPenalty: 0.3,
      presencePenalty: 0.25,
      maxTokens: 2400,
      // 短戏排演要快：关闭 V4 思考模式，避免 600—950 字的小活拖到一两分钟
      disableThinking: true,
      timeoutMs: 120000,
    });

    const script = String(out.content || '').trim();
    if (!script) throw new HttpError(502, 'AI 排演返回为空，请重试');
    const styleProfile = buildStyleProfile(data.chapters, { excludeId: chapterId });
    res.json({
      ok: true,
      chapterId,
      script,
      aiFlavor: detectAiFlavor(script, styleProfile),
      engagement: detectEngagement(script),
      memoryMeta,
      usage: out.usage,
      model: out.model,
    });
  })
);

/* ================================================================
 * 🔍 跨章事实与长记忆互审（对照时序实体账本 + BM25 跨章召回原文 + 伏笔）
 *   POST /api/projects/:pid/ai/cross-audit
 *   body: { chapterId, content? }
 * ================================================================ */
aiProjectRouter.post(
  '/ai/cross-audit',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const chapterId = String(body.chapterId || '');
    if (!chapterId) throw new HttpError(400, '缺少 chapterId');
    const data = await loadProjectData(p._id);
    const ch = data.chapters.find((c) => c.id === chapterId);
    if (!ch) throw new HttpError(404, '章节不存在');
    const draft = String(body.content !== undefined ? body.content : ch.content || '').trim();
    if (!draft) throw new HttpError(400, '本章还没有正文，无法进行跨章事实互审');

    const pack = buildChapterPack(p.toJSON(), data, {
      chapterId,
      extraText: draft.slice(0, 2200),
    });
    const writeCtx = renderPackText(pack);
    const { memoryMeta } = pack;
    const audit = await crossAuditChapter({
      project: p.toJSON(),
      ch,
      draft,
      writeContext: writeCtx,
      memoryMeta,
    });
    if (!audit) throw new HttpError(502, '跨章互审失败，请重试');
    res.json({
      ok: true,
      chapterId,
      audit,
      memoryMeta,
      usage: audit.usage,
      model: audit.model,
    });
  })
);

/* ================================================================
 * 🧠 10 章里程碑自动压缩沉淀（每 10 章压成一条高密度阶段长期记忆）
 *   POST /api/projects/:pid/ai/memory-compress
 *   body: { batchSize?, force? }
 * ================================================================ */
aiProjectRouter.post(
  '/ai/memory-compress',
  asyncH(async (req, res) => {
    const p = req.project;
    const body = req.body || {};
    const batchSize = Math.max(5, Math.min(20, Number(body.batchSize) || 10));
    const force = body.force === true;
    const data = await loadProjectData(p._id);

    const written = (data.chapters || []).filter((c) => countWords(c.content || '') >= 300 || String(c.summary || '').trim());
    if (written.length < batchSize) {
      throw new HttpError(400, `当前已写章节仅 ${written.length} 章，满 ${batchSize} 章后可自动压缩阶段里程碑记忆`);
    }

    const existingMems = data.memory || [];
    const created = [];
    let skippedBlocks = 0;
    const usageAcc = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    let lastModel = '';

    const fullBlocks = Math.floor(written.length / batchSize);
    for (let b = 0; b < fullBlocks; b++) {
      const startNo = b * batchSize + 1;
      const endNo = (b + 1) * batchSize;
      const title = `阶段里程碑 · 第${startNo}—${endNo}章`;
      const existed = existingMems.find((m) => m.title === title);
      if (existed && !force) {
        skippedBlocks++;
        continue;
      }

      const slice = written.slice(b * batchSize, (b + 1) * batchSize);
      const digest = slice
        .map((c) => {
          const sum = String(c.summary || '').trim();
          const snap = c.stateSnapshot && c.stateSnapshot.summaryDelta ? `｜变化：${c.stateSnapshot.summaryDelta}` : '';
          const cash = c.stateSnapshot && c.stateSnapshot.cashOnHand ? `｜银钱：${c.stateSnapshot.cashOnHand}` : '';
          const bodyHead = !sum ? String(c.content || '').slice(0, 260).replace(/\s+/g, ' ') : '';
          return `- ${c.title}：${sum || c.outline || bodyHead}${snap}${cash}`;
        })
        .join('\n');

      const out = await chat({
        model: aiModels().review,
        messages: [
          {
            role: 'system',
            content:
              `你是长篇小说《${p.title}》的长期记忆架构师。` +
              '请把这 10 章压缩成一条极高信息密度的「阶段里程碑记忆」，专供写到第 50、100、300 章时快速回溯、绝不失忆。只保留硬事实，禁止抒情或评价文笔。',
          },
          {
            role: 'user',
            content:
              `【待压缩区间：第 ${startNo}—${endNo} 章】\n${digest}\n\n` +
              '请输出 260—420 字纯文本（不分大标题，用紧凑分项）：\n' +
              '1）主线推进（核心转折与阶段结局）；\n' +
              '2）银钱、债务与关键物件账本（精确数字与归属变动）；\n' +
              '3）核心人物关系、生死/离场及关键秘密知情范围；\n' +
              '4）尚未结清的恩怨、约定与伏笔。',
          },
        ],
        temperature: 0.2,
        maxTokens: 900,
        disableThinking: true,
        timeoutMs: 90000,
      });

      const contentText = String(out.content || '').trim();
      if (out.usage) {
        for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usageAcc[k] += Number(out.usage[k] || 0);
      }
      lastModel = out.model || lastModel;
      if (!contentText) continue;

      if (existed) {
        await Memory.updateOne({ _id: existed.id, projectId: p._id }, { $set: { content: contentText, date: dateStr(), tags: '阶段压缩, 里程碑' } });
        created.push({ id: existed.id, title, updated: true });
      } else {
        const doc = await Memory.create({
          projectId: p._id,
          type: '章节摘要',
          date: dateStr(),
          title,
          content: contentText,
          tags: '阶段压缩, 里程碑',
        });
        created.push({ id: doc.id, title, updated: false });
      }
    }

    res.json({
      ok: true,
      batchSize,
      totalBlocks: fullBlocks,
      created,
      skippedBlocks,
      usage: usageAcc,
      model: lastModel,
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

    const writeCtx = renderPackText(buildChapterPack(p.toJSON(), data, { chapterId }));
    const styleProfile = buildStyleProfile(data.chapters, { excludeId: chapterId });
    const lint = runDeterministicLint(draft);
    const afBefore = detectAiFlavor(draft, styleProfile);
    const engBefore = detectEngagement(draft);
    const review = await reviewChapterDraft({
      project: p.toJSON(),
      ch,
      writeContext: writeCtx,
      plan: ch.writingPlan || '',
      draft,
      lintReport: lint,
      aiFlavorReport: afBefore,
      engagementReport: engBefore,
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
      aiFlavor: detectAiFlavor(finalText, styleProfile),
      engagement: detectEngagement(finalText),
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
      : renderPackText(buildChapterPack(p.toJSON(), data, { chapterId, extraText: userMessage }));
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
    const diagBlock = curContent.trim()
      ? `\n【当前正文零延迟体检（供你精准点破 AI 腔与枯燥点）】\n${formatAiFlavor(detectAiFlavor(curContent, buildStyleProfile(data.chapters, { excludeId: chapterId })))}\n${formatEngagement(detectEngagement(curContent))}\n`
      : '';

    const turnPrompt =
      `【当前章节最新状态】\n` +
      `章节：${chDoc.title}（${chDoc.status}，共 ${countWords(curContent)} 字）\n` +
      `本章细纲：${chDoc.outline || '（无）'}\n` +
      `本章摘要：${chDoc.summary || '（无）'}\n` +
      diagBlock +
      `当前正文：\n<<<当前正文开始>>>\n${clippedBody || '（本章正文目前为空）'}\n<<<当前正文结束>>>\n` +
      (selection ? `\n【作者当前选中的正文片段（${countWords(selection)} 字）】\n<<<选中片段开始>>>\n${selection}\n<<<选中片段结束>>>\n` : '') +
      `\n【作者本次发言】\n${userMessage}`;

    const out = await chat({
      model: aiModels().write,
      messages: [{ role: 'system', content: system }, ...prevMsgs, { role: 'user', content: turnPrompt }],
      temperature: 0.72,
      frequencyPenalty: 0.2,
      presencePenalty: 0.15,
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
        scene = String(ch.content || '').trim() || String(ch.summary || ch.outline || '').trim();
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
    const summary = String(ch.outline || ch.summary || '').trim();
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
  const srcText = hasContent ? ch.content : ch.summary || ch.outline || '';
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
    const valid = targets.filter((c) => (c.content || '').trim() || (c.summary || '').trim() || (c.outline || '').trim());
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
    const srcText = hasContent ? String(ch.content) : String(ch.summary || ch.outline || '');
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
