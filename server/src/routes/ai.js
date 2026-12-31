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
  clipHeadTail,
} from '../services/qualityGate.js';
import { asyncH, HttpError, countWords, dateStr } from '../utils.js';
import { buildSystemBase, buildPlanCoolPoints, getProjectStyle, setProjectStyleCache, getProjectStyleCache } from '../services/styleGuide.js';
import { collectPrevTexts } from '../services/bookLint.js';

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

// 写作风格由 services/styleGuide.js 按 projectId 隔离加载（每本书独立一套，互不串味）
aiProjectRouter.use(
  asyncH(async (req, res, next) => {
    const style = await getProjectStyle(req.project._id, req.project);
    setProjectStyleCache(req.project._id, style);
    next();
  })
);

const systemBase = (project) => buildSystemBase(project);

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
    const planHash = sha1Short(`p10|${chDoc.title}|${chDoc.outline || chDoc.summary || ''}|${prevSig}|${withLib ? 'full' : 'compact'}`);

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
    const st = getProjectStyleCache(p._id);
    const planTarget = Math.min(4800, Math.max(st.chapterWords, Number(body.targetWords) || st.targetWords));
    const taskBlock =
      `【任务：制定本章「高能戏剧分镜脚本」】\n` +
      `当前章节：${chDoc.title}（第 ${chIdx + 1} / ${chapters.length} 章，当前已写 ${countWords(existingBody)} 字）\n` +
      `本章细纲：\n${chDoc.outline || chDoc.summary || '（暂无细纲，请依据上一章结尾与下一章边界拟定）'}\n` +
      (existingBody
        ? `\n本章已有草稿节选（头尾取样；指出草稿哪里平淡/AI味重、思路怎么改活，不要照抄草稿）：\n<<<已有草稿>>>\n${clipHeadTail(existingBody, 1400, 0.4)}\n<<<结束>>>\n`
        : '') +
      (extra ? `\n作者特别要求（必须体现进脚本）：\n${extra}\n` : '') +
      `\n请严格依据「章节写作包」里的细纲、上章结尾、出场人物卡与相关设定，输出一份可直接照着写出约 ${planTarget} 字（至少 ${st.chapterWords} 字，目标 ${Math.max(st.chapterWords, planTarget - 150)}—${planTarget + 350} 字）正文的【戏剧分镜脚本】（700—950 字，纯文本；不增添细纲与写作包里没有的关键新人物或新设定）：\n` +
      `${buildPlanCoolPoints(st)}。\n` +
      `二、开篇第一拍：第一段从什么人物动作、反常物件、局势推进或带刺对白自然切入（严禁用“咚！”“啪！”“砰！”“咣当！”“哗啦！”等拟声词/声音开头，也严禁每章机械报“几月几日”）。\n` +
      `三、硬事实锁死（3—4 条）：①大时间段与季节/地点（不必每章硬写几月几日，保证季节连贯不突跳冬夏即可，仅契约到期或历史大节点才点具体日期）；②关键人物当前状态与“谁知道什么”（若为第 1 章开篇，必须明确写入主角穿越前世身份与原主惨境的反差、不解与自嘲，绝不可把主角写成本土闷葫芦）；③如涉及交易、工坊耗料或对账，照抄写作包已有数字并核平加减（无则从简，不硬凑数字）；④逻辑自检：反派绝不无故递出把柄或莫名退缩，每一步进退必须有真实利益与威慑依据。\n` +
      `四、两幕核心大戏调度：\n` +
      `  【上幕｜入戏起势与摩擦拉扯（占全章前半）】地点·时间：\n` +
      `    · 主角目标 vs 对手/配角的真实私心与阻挠手段：\n` +
      `    · 交锋节拍（压/疑 → 试探/顶回 → 反将/露马脚）与必写物件/活对白：\n` +
      `    · 中场转折落点：\n` +
      `  【下幕｜升级反转与落子收束（占全章后半）】地点·时间：\n` +
      `    · 矛盾升级点与主角破局手筋（信息差/筹码捆绑/规则压人/工艺或战法破局）：\n` +
      `    · 对手破防或局势反转的具体反应与市井/现场细节：\n` +
      `五、章末活钩子：落在本章细纲预定的收束点（具体画面、突发异变、露馅危机或带刺短话），事件落定即收。\n` +
      `直接输出上述五部分纯文本，不要客套话，不要 Markdown 符号。`;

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
    const stylePresetObj = getStylePreset(body.stylePreset, getProjectStyleCache(p._id));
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
    // 跨章复述防线：把前面最多 4 章正文交给 lint 比对（与前文连续 ≥18 字照抄直接判 high）
    const prevTextsForLint = ch ? collectPrevTexts(chapters, ch.id, 4) : [];

    const content = ch ? String(ch.content || '') : '';
    const selection = String(body.selection || '');
    const instruction = String(body.instruction || '').trim();
    const writingPlan = String(body.writingPlan !== undefined ? body.writingPlan : (ch && ch.writingPlan) || '').trim();
    const st = getProjectStyleCache(p._id);
    const defaultWords = task === 'fromSummary' ? st.targetWords : 1200;
    const targetWords = Math.min(6000, Math.max(task === 'fromSummary' ? st.chapterWords : 200, Number(body.targetWords) || defaultWords));
    const hardMaxWords = task === 'fromSummary' ? Math.max(targetWords + 300, Math.round(targetWords * 1.2)) : 0;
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
        `\n【续写要点】紧接上文物理位置、时辰与人物已知信息，把当前一幕的对抗与拉扯演透；对话要有贴合本书时代的市井腔调、人情世故与潜台词，严禁写成三五个字的“电报体”干瘪问答，也不要为了避 AI 味而砍掉主角的心理盘算与情绪张力；字数严格控制在 ${targetWords} 字左右（不超过 ${Math.round(targetWords * 1.25)} 字），结尾停在具体动作、异变或带刺短话上。\n` +
        `直接输出纯小说正文，段间空行，不要标题、编号或 Markdown。` +
        (instruction ? `\n作者额外要求（最高优先级）：${instruction}` : '');
      temperature = 0.88;
      maxTokens = Math.min(4800, Math.max(1000, Math.round(targetWords * 1.25) + 200));
    } else if (task === 'fromSummary') {
      const hasDraft = !!content.trim();
      const minWords = Math.max(st.chapterWords, targetWords - 150);
      const maxWords = hardMaxWords;
      const draftBlock = hasDraft
        ? `\n本章当前已有正文草稿（共 ${countWords(content)} 字，保留其中合理桥段与硬事实，在此基础上脱去 AI 腔、强化博弈与现场感，完善成完整一章；长稿按头尾节选，章末内容必须保留）：\n<<<已有草稿开始>>>\n${clipHeadTail(content, 12000, 0.35)}\n<<<已有草稿结束>>>\n`
        : '';
      taskBlock =
        `【任务：一气呵成写完整章（目标：${minWords}—${targetWords + 200} 汉字，硬上限严禁超过 ${maxWords} 字）】\n` +
        `章节：${ch ? ch.title : '（未指定）'}\n` +
        `本章细纲：\n${(ch && (ch.outline || ch.summary)) || '（无细纲，请严格按章节写作包里的上一章结尾与下一章边界推进本章）'}\n` +
        (writingPlan ? `\n本章戏剧脚本（按开篇第一拍、两幕核心交锋与章末活钩子展开）：\n${writingPlan}\n` : '') +
        draftBlock +
        `\n【成稿要点】按系统设定与当前所选文风策略执行：前三句直接入戏；把冲突、人物私心、贴合本书时代的市井腔调与主角心理盘算写活写透，严禁写成三五个字的“电报体”哑巴对白，也严禁让反派无故递把柄或莫名退缩；严格控字数，宁可节奏干脆精炼，绝不注水或突破 ${maxWords} 字上限；参考写作包「文风标杆切片」的节奏手感（绝不照抄其句子与人名）；停在细纲预定的收束点，不提前跨入下一章。直接输出纯小说正文，段间空行，不要标题、序号、分隔线或 Markdown。` +
        (instruction ? `\n\n【作者特别要求（最高优先级，务必落实）】\n${instruction}` : '');
      temperature = 0.88;
      maxTokens = Math.min(6000, Math.max(1800, Math.round(maxWords * 1.15) + 200));
    } else if (task === 'dramatize') {
      const src = selection || content;
      if (!src.trim()) throw new HttpError(400, '没有可精修的正文：请先在写作台写一些内容');
      const clipped = src.length > 12000 ? src.slice(0, 12000) : src;
      const afBefore = detectAiFlavor(clipped, styleProfile);
      const engBefore = detectEngagement(clipped);
      taskBlock =
        `【任务：脱 AI 腔 + 注入活人感与阅读趣味（深度戏剧重塑）】\n` +
        `原稿当前体检：\n${formatAiFlavor(afBefore)}\n${formatEngagement(engBefore)}\n\n` +
        `待改造原稿${selection ? '（章节节选）' : '（整章正文）'}：\n` +
        `<<<原文开始>>>\n${clipped}\n<<<原文结束>>>\n\n` +
        `严格保留原稿的全部核心事件、先后因果、数字/日期/人物状态，针对上方体检抓出的病灶彻底重塑：\n` +
        `1. 合并碎片回车与 PPT 汇报段为扎实场景段，斩断旁白自问自答；\n` +
        `2. 救活配角私心与对白拉扯，补出具体动作、物件触感与自然反差；\n` +
        `3. 改活平淡开篇，删净章末文艺总结、吹灯收尾或多余叹气/心理独白，落到具体动作、异变或带刺短话；\n` +
        `4. 字数保持原文 92%—115%，直接输出改好后的完整纯正文，不要解释或标题。` +
        (instruction ? `\n\n作者额外要求（最高优先级）：${instruction}` : '');
      temperature = 0.85;
      maxTokens = Math.min(8192, Math.max(3200, Math.round(countWords(clipped) * 2.3) + 400));
    } else if (task === 'polish') {
      const src = selection || content;
      if (!src.trim()) throw new HttpError(400, '没有可润色的正文：请先在写作台写一些内容');
      const clipped = src.length > 12000 ? src.slice(0, 12000) : src;
      const afBefore = detectAiFlavor(clipped, styleProfile);
      const engBefore = detectEngagement(clipped);
      taskBlock =
        `【任务：精细润色去 AI 味（不动情节与数字，专修腔调、节奏与质感）】\n` +
        `当前扫描提示：\n${formatAiFlavor(afBefore)}\n${formatEngagement(engBefore)}\n\n` +
        `待润色文字${selection ? '（章节节选）' : '（整章正文）'}：\n` +
        `<<<原文开始>>>\n${clipped}\n<<<原文结束>>>\n\n` +
        `仅针对上方扫描指出的 AI 腔与干瘪处做精细润色，遵循系统文风策略；严禁改变情节、金额、日期、人物状态，字数不低于原文 90%。直接输出润色后的纯正文，不要解释或标题。` +
        (instruction ? `\n额外要求：${instruction}` : '');
      temperature = 0.78;
      maxTokens = Math.min(8192, Math.round(countWords(clipped) * 2.2) + 400);
    } else if (task === 'check') {
      const bodyText = clipHeadTail(String(content || '').trim(), 14000, 0.3);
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
    const autoReview = body.autoReview !== false && ['fromSummary', 'continue', 'dramatize'].includes(task);
    const writeCtxForReview = useFull ? renderPackText(builtPack) : ctx;

    // 通用收尾：代码硬校验 + 一次低温度审稿门禁 + 必要时最多一轮外科修稿（避免连续两轮整章重写把文气磨平）
    const lintOpts = { era: p.era, style: getProjectStyleCache(p._id), targetWords, maxWords: hardMaxWords, prevTexts: prevTextsForLint };
    async function finalizeWithGate(rawText, usageAcc) {
      let text = String(rawText || '').trim();
      const lintBefore = runDeterministicLint(text, lintOpts);
      let aiFlavor = text ? detectAiFlavor(text, styleProfile) : null;
      let engagement = text ? detectEngagement(text) : null;
      let repaired = false;
      if (!autoReview || !text) {
        return { content: text, lint: lintBefore, review: null, repaired: false, aiFlavor, engagement };
      }
      let review = null;
      try {
        review = await reviewChapterDraft({
          project: p.toJSON(),
          ch,
          writeContext: writeCtxForReview,
          plan: writingPlan,
          draft: text,
          lintReport: lintBefore,
          aiFlavorReport: aiFlavor,
          engagementReport: engagement,
        });
        if (review.usage) {
          for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usageAcc[k] += Number(review.usage[k] || 0);
        }
        if (!review.passed) {
          const rep = await repairDraft({
            project: p.toJSON(),
            draft: text,
            review,
            writeContext: writeCtxForReview,
            targetWords,
            maxWords: hardMaxWords,
          });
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
      aiFlavor = text ? detectAiFlavor(text, styleProfile) : aiFlavor;
      engagement = text ? detectEngagement(text) : engagement;
      return { content: text, lint: repaired && review && review.lintAfter ? review.lintAfter : lintBefore, review, repaired, aiFlavor, engagement };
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
        const soFar = parts.join('\n\n');
        const writtenSoFar = hadPrior ? 0 : countWords(soFar);
        const remWeightSum = weights.slice(i).reduce((a, b) => a + b, 0) || 1;
        const remBudget = Math.max(450, targetWords - writtenSoFar);
        const goal = Math.round(remBudget * (weights[i] / remWeightSum));
        const lo = Math.max(380, goal - 140);
        const hi = Math.max(lo + 160, goal + 120);
        const sceneHardCap = hi + 100;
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
          `\n【本段写作要点（严格控字数：本段 ${lo}—${hi} 字，硬上限 ${sceneHardCap} 字；整章目标约 ${targetWords} 字、严禁超过 ${hardMaxWords} 字）】\n` +
          (isFirst
            ? `1. **前三句自然入戏**：从人物动作、反常物件、局势推进或带刺对白切入（严禁用“咚！”“啪！”“砰！”“咣当！”“哗啦！”等拟声词/声音开头，也不要每章机械报“几月几日”，保证大时间与季节连贯即可）。\n`
            : `1. **无缝衔接、陡然加压**：紧接上段交接卡的物理位置、物件与最后一句往下推，严禁重写开场或重复已禁止的动作。\n`) +
          `2. **精炼演透本幕博弈**：遵循系统文风策略与避坑规则，写活人物私心、现场感与有来有回的拉扯；硬事实（时间/地点/金额/已知信息）严格对齐细纲、交接卡与写作包；行文紧凑干脆，严禁注水拖长突破 ${sceneHardCap} 字上限。\n` +
          (isLast
            ? `3. **章末活钩子**：落在本章细纲预定的收束点（突发异变、露馅危机、对峙画面或带刺短话），事件落定即收，不跨入下一章。\n`
            : `3. **中场留势**：停在冲突升级点、意外消息或反常细节上，把后半幕高潮留给下一段，绝不提前收全章。\n`) +
          `4. 格式纯净：直接输出小说正文，段间空行，不要标题、场次编号、分隔线（---）或 Markdown。` +
          (instruction ? `\n\n作者特别要求（最高优先级）：\n${instruction}` : '');
        const out = await chat({
          model: aiModels().write,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: sceneTask },
          ],
          temperature: 0.88,
          frequencyPenalty: 0.12,
          presencePenalty: 0.1,
          maxTokens: Math.min(3600, Math.max(700, Math.round(sceneHardCap * 1.08) + 120)),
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
            lint: runDeterministicLint(joined, { era: p.era, style: getProjectStyleCache(p._id), prevTexts: prevTextsForLint }),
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
      frequencyPenalty: isProseTask ? 0.12 : 0,
      presencePenalty: isProseTask ? 0.1 : 0,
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
    const stylePresetObj = getStylePreset(body.stylePreset, getProjectStyleCache(p._id));

    const extra = [opponent, conflictSeed, directorNote].filter(Boolean).join('\n');
    const pack = buildChapterPack(p.toJSON(), data, { chapterId, extraText: extra });
    const writeCtx = renderPackText(pack);
    const { memoryMeta } = pack;

    const system =
      `${systemBase(p)}\n\n${stylePresetObj.prompt}\n\n` +
      '## 当前模式：🎭 戏台排演（先排活人对手戏，彻底消灭捧哏 NPC 与 AI 流水账）\n' +
      `- 你现在是贴合本书时代（${p.era || '本书设定时代'}）与文风的顶级话本编剧兼排演导演。任务：不写大段枯燥旁白，直接把本章最核心的一场**人物正面交锋**演出来（约 600—950 字）！\n` +
      '- 铁律：① 对手/配角必须**有自己的贪心、油滑、怯懦、小算盘或靠山**，绝不顺着主角说话，绝不当问“多大/怎么办”的捧哏！\n' +
      '  ② 走完完整博弈拍子：先试探/压迫 → 对手装傻、敷衍、占便宜或反咬 → 主角亮出具体数字/物件/规则或一句冷幽默损话反将一军 → 对手神态破防或局势翻盘。\n' +
      '  ③ 对白占 55%—70%，每句对话前后必须夹带极具体的动作、手头物件、现场声音或神态细节（茶碗、兵器、账册、鞋底泥、眼角余光），禁止任何抽象心理词、禁止自问自答、禁止文艺金句总结！\n' +
      '  ④ 严格遵守写作包里的硬事实、钱粮数额、人物已知信息与称谓，可直接无缝融进章节正文。\n\n' +
      `## 章节写作包（含长记忆与跨章原文召回）\n${writeCtx}`;

    const userPrompt = prevScript
      ? `【上一轮排演稿】\n<<<上一轮排演>>>\n${prevScript}\n<<<结束>>>\n\n` +
        `【导演新一轮微调要求】\n${directorNote || '把对手写得再油滑/难缠一点，加一处贴合时代语境的冷幽默反差，让对话更带刺！'}\n\n` +
        '请按导演要求重排或续排这场对手戏（600—950 字纯小说场景段，可直接落入正文，不要剧本冒号格式、不要解释）。'
      : `章节：${ch.title}\n` +
        `本章细纲：\n${ch.outline || ch.summary || '（按上一章结尾推进）'}\n` +
        (opponent ? `指定对手/主要配角：${opponent}\n` : '（请自动从本章细纲/出场人物卡里挑出最该和主角正面摩擦的 1—2 个核心对手/配角）\n') +
        (conflictSeed ? `本场冲突引子：${conflictSeed}\n` : '') +
        (directorNote ? `导演额外要求：${directorNote}\n` : '') +
        '\n请直接写出这场 600—950 字的高张力活人对手戏（直接用纯小说段落与引号对白，不要“人名：”这种剧本冒号格式，不要标题或说明）。';

    const out = await chat({
      model: aiModels().write,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.9,
      frequencyPenalty: 0.15,
      presencePenalty: 0.12,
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
    const prevTextsForReview = collectPrevTexts(data.chapters, chapterId, 4);
    const lint = runDeterministicLint(draft, {
      era: p.era,
      style: getProjectStyleCache(p._id) || (await getProjectStyle(p._id, p)),
      prevTexts: prevTextsForReview,
    });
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
 * 写作讨论与实时改稿（按章节持久化多轮对话 + 手术刀局部补丁 + 改前后质检对比 + 一键应用）
 *   GET    /api/projects/:pid/chapters/:id/discussions         → 获取本章讨论记录
 *   DELETE /api/projects/:pid/chapters/:id/discussions         → 清空本章讨论记录
 *   DELETE /api/projects/:pid/chapters/:id/discussions/:msgId  → 删除单条或成对讨论记录
 *   PATCH  /api/projects/:pid/chapters/:id/discussions/:msgId  → 标记改稿/单条补丁已应用
 *   POST   /api/projects/:pid/ai/discuss                       → 发送讨论消息并获取建议/局部补丁/修改稿
 * ================================================================ */
function cleanEditBlock(s) {
  return String(s || '')
    .trim()
    .replace(/^```(?:markdown|md|text)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();
}

function findFuzzyRange(content, target) {
  const src = String(content || '');
  const needle = String(target || '').trim();
  if (!src || !needle) return null;
  const exactIdx = src.indexOf(needle);
  if (exactIdx >= 0) return { start: exactIdx, end: exactIdx + needle.length };
  // 容错空白/换行差异（保留原位置映射）
  const normChars = [];
  const posMap = [];
  let prevSpace = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      if (!prevSpace) {
        normChars.push(' ');
        posMap.push(i);
        prevSpace = true;
      }
    } else {
      normChars.push(ch);
      posMap.push(i);
      prevSpace = false;
    }
  }
  const normSrc = normChars.join('');
  const normNeedle = needle.replace(/\s+/g, ' ').trim();
  if (!normNeedle) return null;
  const ni = normSrc.indexOf(normNeedle);
  if (ni < 0) return null;
  const start = posMap[ni];
  const lastNormIdx = ni + normNeedle.length - 1;
  const end = posMap[lastNormIdx] + 1;
  return { start, end };
}

function parseDiscussOutput(raw) {
  const full = String(raw || '').trim();

  // 1) 优先解析多处手术刀局部补丁块 <<<局部修改>>> ... <<<结束>>>
  const patchBlockRe = /<<<局部修改>>>\s*([\s\S]*?)\s*<<<结束>>>/;
  const pm = full.match(patchBlockRe);
  if (pm) {
    const inner = String(pm[1] || '');
    const patches = [];
    const itemRe = /<<<原句>>>\s*([\s\S]*?)\s*<<<改为>>>\s*([\s\S]*?)(?:<<<说明>>>\s*([\s\S]*?))?(?=<<<项结束>>>|<<<原句>>>|$)/g;
    let im;
    while ((im = itemRe.exec(inner)) !== null) {
      const find = cleanEditBlock(im[1]);
      const replace = cleanEditBlock(im[2]);
      const reason = String(im[3] || '').replace(/<<<项结束>>>/g, '').trim();
      if (find && replace !== undefined) {
        patches.push({ find, replace, reason, applied: false });
      }
    }
    const display = full.replace(patchBlockRe, '').replace(/\n{3,}/g, '\n\n').trim();
    if (patches.length) {
      return {
        content: display || `已定位 ${patches.length} 处需要精准修改的段落，请核对对比后勾选应用：`,
        editMode: 'patches',
        editText: '',
        patches,
      };
    }
  }

  // 2) 解析单块修改（替换选段 / 修改正文 / 追加正文 / 修改摘要）
  const re = /<<<(替换选段|修改正文|追加正文|修改摘要)>>>\s*([\s\S]*?)\s*<<<结束>>>/;
  const m = full.match(re);
  if (!m) {
    return { content: full, editMode: '', editText: '', patches: [] };
  }
  const tagMap = {
    替换选段: 'replace_selection',
    修改正文: 'replace_all',
    追加正文: 'append',
    修改摘要: 'summary',
  };
  const editMode = tagMap[m[1]] || 'replace_all';
  const editText = cleanEditBlock(m[2]);
  const display = full.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  const fallbackDesc = {
    replace_selection: '已生成选中片段的修改版本，可查看对比或微调后一键替换选段：',
    replace_all: '已生成修改后的正文，可先切「对比视图」核对改动再一键应用：',
    append: '已生成续写/追加内容，可在下方微调后一键追加到正文末尾：',
    summary: '已生成修改后的本章摘要，可在下方一键更新本章摘要：',
  };
  return {
    content: display || fallbackDesc[editMode] || '已生成修改建议：',
    editMode,
    editText,
    patches: [],
  };
}

function buildEditDiagnostics({ curContent, selection, parsed, style, styleProfile }) {
  if (!parsed.editMode || parsed.editMode === 'summary') return null;
  let simulated = curContent;
  let matchCount = 0;
  let totalPatches = 0;

  if (parsed.editMode === 'patches' && parsed.patches.length) {
    totalPatches = parsed.patches.length;
    for (const p of parsed.patches) {
      const range = findFuzzyRange(simulated, p.find);
      if (range) {
        simulated = simulated.slice(0, range.start) + p.replace + simulated.slice(range.end);
        matchCount++;
      }
    }
  } else if (parsed.editMode === 'replace_selection' && parsed.editText) {
    const range = findFuzzyRange(simulated, selection);
    if (range) {
      simulated = simulated.slice(0, range.start) + parsed.editText + simulated.slice(range.end);
      matchCount = 1;
    }
    totalPatches = 1;
  } else if (parsed.editMode === 'replace_all' && parsed.editText) {
    simulated = parsed.editText;
  } else if (parsed.editMode === 'append' && parsed.editText) {
    const base = simulated.replace(/\s+$/, '');
    simulated = (base ? base + '\n\n' : '') + parsed.editText;
  } else {
    return null;
  }

  const evalText = (txt) => {
    if (!String(txt || '').trim()) {
      return { words: 0, ai: 0, eng: 0, lintHigh: 0, lintMed: 0, hits: [] };
    }
    const lint = runDeterministicLint(txt, { style });
    const af = detectAiFlavor(txt, styleProfile);
    const eng = detectEngagement(txt);
    return {
      words: lint.wordCount,
      ai: af.score,
      eng: eng.score,
      lintHigh: lint.highCount,
      lintMed: lint.medCount,
      hits: lint.hits.slice(0, 6).map((h) => h.msg),
    };
  };

  return {
    before: evalText(curContent),
    after: evalText(simulated),
    matchCount,
    totalPatches,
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

aiProjectRouter.delete(
  '/chapters/:id/discussions/:msgId',
  asyncH(async (req, res) => {
    const doc = await Chapter.findOne({ _id: req.params.id, projectId: req.project._id }).select('discussions');
    if (!doc) throw new HttpError(404, '章节不存在');
    const idx = doc.discussions.findIndex((m) => String(m._id) === String(req.params.msgId));
    if (idx < 0) throw new HttpError(404, '讨论消息不存在');
    const pair = String(req.query.pair || '') === '1';
    const removedIds = [];
    if (pair) {
      const target = doc.discussions[idx];
      if (target.role === 'assistant' && idx > 0 && doc.discussions[idx - 1].role === 'user') {
        removedIds.push(String(doc.discussions[idx - 1]._id), String(target._id));
        doc.discussions.splice(idx - 1, 2);
      } else if (target.role === 'user' && idx + 1 < doc.discussions.length && doc.discussions[idx + 1].role === 'assistant') {
        removedIds.push(String(target._id), String(doc.discussions[idx + 1]._id));
        doc.discussions.splice(idx, 2);
      } else {
        removedIds.push(String(target._id));
        doc.discussions.splice(idx, 1);
      }
    } else {
      removedIds.push(String(doc.discussions[idx]._id));
      doc.discussions.splice(idx, 1);
    }
    await doc.save();
    res.json({ ok: true, removedIds });
  })
);

aiProjectRouter.patch(
  '/chapters/:id/discussions/:msgId',
  asyncH(async (req, res) => {
    const doc = await Chapter.findOne({ _id: req.params.id, projectId: req.project._id }).select('discussions');
    if (!doc) throw new HttpError(404, '章节不存在');
    const msg = doc.discussions.id(req.params.msgId);
    if (!msg) throw new HttpError(404, '讨论消息不存在');
    const b = req.body || {};
    if (b.applied !== undefined) msg.applied = !!b.applied;
    if (Array.isArray(b.appliedPatchIndices) && Array.isArray(msg.patches)) {
      for (const pi of b.appliedPatchIndices) {
        if (msg.patches[pi]) msg.patches[pi].applied = true;
      }
      if (msg.patches.length && msg.patches.every((p) => p.applied)) {
        msg.applied = true;
      }
      msg.markModified('patches');
    }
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
    const mode = ['auto', 'chat', 'edit'].includes(body.mode) ? body.mode : 'auto';
    if (!chapterId) throw new HttpError(400, '缺少 chapterId');
    if (!userMessage) throw new HttpError(400, '请输入讨论内容或修改要求');

    const chDoc = await Chapter.findOne({ _id: chapterId, projectId: p._id });
    if (!chDoc) throw new HttpError(404, '章节不存在');

    const data = await loadProjectData(p._id);
    const style = getProjectStyleCache(p._id) || (await getProjectStyle(p._id, p));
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

    const modeDirective =
      mode === 'chat'
        ? '\n- **【本次模式：仅讨论诊断】**：作者只想先讨论、查错或对比方案。**严禁输出任何 `<<<...>>>` 改稿标记块**，直接给出犀利、具体、带原句证据的诊断与 2—3 套差异化方案即可，干练高效！'
        : mode === 'edit'
          ? '\n- **【本次模式：直接出改稿】**：作者明确要求落笔修改。先用 1—3 句点明核心改动，然后**必须**按下方对应标记块输出可直接一键应用到编辑器的纯小说文本！若是改几处分散问题（称呼错乱、个别段落逻辑/对白），优先用 `<<<局部修改>>>` 手术刀多处补丁，避免无谓重写好段落；若作者选中了片段，优先用 `<<<替换选段>>>`；若需重写全章才用 `<<<修改正文>>>`。'
          : '\n- **【本次模式：智能判断】**：如果作者是在提问、查错或商量剧情，先给一针见血的诊断与 2—3 套差异化方案（不吐整章正文）；只要作者要求修改、重写、润色、精修、续写或把方案落成正文，**务必**附带下方对应标记块（分散多处问题优先用 `<<<局部修改>>>` 精准手术刀，选中片段用 `<<<替换选段>>>`，整章大改才用 `<<<修改正文>>>`）。';

    const discussRules =
      '\n## 当前模式：边写边聊 · 金牌主编级讨论与手术刀改稿\n' +
      '- 你是严谨、毒舌、懂爽点与烟火气的金牌责编搭档，不是迎合夸奖的客服。\n' +
      '- 审稿与讨论五条铁律：① 绝不盲目吹捧，凡发现**称呼/辈分/亲属称谓串线、角色视角越界（POV 上帝视角泄露）、工具人无戒备降智、钱账/人数/时间/物理常识硬伤、AI 套话或碎片回车**，直接点出原句与根因；② 严格对照上方全库人物卡、称呼铁律、年代史实禁区、伏笔与上章状态快照；③ 给构思方案时抛 2—3 套差异化打法（点清冲突张力、人物私心与对后续伏笔的影响）；④ 绝不把作者上下文里角色尚不知情的设定泄露到配角台词里；⑤ 涉及工艺/商战推进时讲究原料、人手、代价与合理节奏。' +
      modeDirective +
      '\n- **改稿标记格式（标记内部只能放可直接落入编辑器的纯小说文本，禁放序号、解释、标题或 Markdown 符号；每次回复最多使用一种标记块）**：\n' +
      '  1. **手术刀多处局部修改（最推荐用于修称呼、修逻辑漏洞、改几段对白，不破坏全章其余好段落）**：\n' +
      '<<<局部修改>>>\n<<<原句>>>\n（从当前正文原样摘取需要修改的完整句段，保证唯一可定位）\n<<<改为>>>\n（替换后的纯小说文本）\n<<<说明>>>\n（一句话点明为何改）\n<<<项结束>>>\n（可重复多组 <<<原句>>>...<<<项结束>>>）\n<<<结束>>>\n' +
      '  2. 作者引用了【选中片段】且仅修改该片段：\n' +
      '<<<替换选段>>>\n（替换后的纯正文）\n<<<结束>>>\n' +
      '  3. 需大改/重写整章正文：\n' +
      '<<<修改正文>>>\n（完整的新正文）\n<<<结束>>>\n' +
      '  4. 接在正文末尾续写/新增段落：\n' +
      '<<<追加正文>>>\n（待追加的新段落）\n<<<结束>>>\n' +
      '  5. 修改本章摘要：\n' +
      '<<<修改摘要>>>\n（新的本章摘要）\n<<<结束>>>';

    const ctxLabel = useFull ? '全库资料与长期记忆（全量上下文）' : '章节精准写作包（自动联动人物/世界观/资料库考据/伏笔/时间线/记忆）';
    const system = `${systemBase(p)}\n\n## 写作约定（必须遵守）\n${conventions || '（以系统预设与本项目风格规则为准）'}\n\n## ${ctxLabel}（约 ${countWords(ctx)} 字）\n${ctx}\n${discussRules}`;

    // 取最近 16 条历史讨论保持多轮连贯
    const prevMsgs = (chDoc.discussions || []).slice(-16).map((m) => {
      let text = m.content || '';
      if (m.role === 'user' && m.selection) {
        text = `【引用选段】\n${m.selection.slice(0, 800)}\n\n${text}`;
      }
      if (m.role === 'assistant') {
        if (m.editMode === 'patches' && Array.isArray(m.patches) && m.patches.length) {
          const brief = m.patches
            .slice(0, 8)
            .map((pt, i) => `${i + 1}. ${pt.reason || '局部修改'}：「${String(pt.find || '').slice(0, 40)}」→「${String(pt.replace || '').slice(0, 40)}」`)
            .join('\n');
          text = `${text}\n\n[上次提供的 ${m.patches.length} 处局部补丁]：\n${brief}`;
        } else if (m.editText) {
          text = `${text}\n\n[上次提供的改稿内容（${countWords(m.editText)}字）]：\n${m.editText.slice(0, 1800)}`;
        }
      }
      return { role: m.role, content: text };
    });

    const curContent = String(chDoc.content || '');
    const clippedBody = curContent.length > 14000 ? '……（前文略）\n' + curContent.slice(-14000) : curContent;
    const selection = String(body.selection || '').trim().slice(0, 4000);
    const styleProfile = buildStyleProfile(data.chapters, { excludeId: chapterId });

    // 上一章事实快照（帮助精准核查跨章钱账、时间、人物位置、已知信息边界）
    const chIdx = data.chapters.findIndex((x) => x.id === chapterId);
    const prevCh = chIdx > 0 ? data.chapters[chIdx - 1] : null;
    let prevSnapBlock = '';
    if (prevCh && prevCh.stateSnapshot) {
      const s = prevCh.stateSnapshot;
      prevSnapBlock =
        `\n【上一章（${prevCh.title}）结束状态快照（核查时间/钱账/位置/已知信息边界必看）】\n` +
        `- 时间/地点：${s.time || '未注'} ｜ ${s.location || '未注'}\n` +
        (s.cashOnHand ? `- 银钱资产：${s.cashOnHand}\n` : '') +
        (s.summaryDelta ? `- 局势变动：${s.summaryDelta}\n` : '') +
        (Array.isArray(s.keyItems) && s.keyItems.length ? `- 关键物件：${s.keyItems.join('；')}\n` : '');
    }

    let diagBlock = '';
    if (curContent.trim()) {
      const lint = runDeterministicLint(curContent, { style });
      const lintLines = lint.hits.length
        ? lint.hits.slice(0, 10).map((h) => `  · [${h.severity}/${h.type}] ${h.msg}`).join('\n')
        : '  · 无硬禁用词/格式硬伤命中';
      diagBlock =
        `\n【当前正文零延迟体检（供你精准点破硬伤、AI 腔与枯燥点）】\n` +
        `- 硬校验：${lint.passed ? '通过' : '未通过'}（高危 ${lint.highCount} / 中危 ${lint.medCount}）\n${lintLines}\n` +
        `${formatAiFlavor(detectAiFlavor(curContent, styleProfile))}\n` +
        `${formatEngagement(detectEngagement(curContent))}\n`;
    }

    const turnPrompt =
      `【当前章节最新状态】\n` +
      `章节：${chDoc.title}（${chDoc.status}，共 ${countWords(curContent)} 字）\n` +
      `本章细纲：${chDoc.outline || '（无）'}\n` +
      `本章摘要：${chDoc.summary || '（无）'}\n` +
      prevSnapBlock +
      diagBlock +
      `当前正文：\n<<<当前正文开始>>>\n${clippedBody || '（本章正文目前为空）'}\n<<<当前正文结束>>>\n` +
      (selection ? `\n【作者当前选中的正文片段（${countWords(selection)} 字）】\n<<<选中片段开始>>>\n${selection}\n<<<选中片段结束>>>\n` : '') +
      `\n【作者本次发言（模式：${mode === 'chat' ? '仅讨论' : mode === 'edit' ? '直接改稿' : '智能'}）】\n${userMessage}`;

    const out = await chat({
      model: aiModels().write,
      messages: [{ role: 'system', content: system }, ...prevMsgs, { role: 'user', content: turnPrompt }],
      temperature: mode === 'chat' ? 0.62 : 0.7,
      frequencyPenalty: 0.18,
      presencePenalty: 0.12,
      maxTokens: mode === 'chat' ? 2400 : 4800,
      timeoutMs: 180000,
    });

    const parsed = parseDiscussOutput(out.content);
    const diagnostics = buildEditDiagnostics({ curContent, selection, parsed, style, styleProfile });

    // 持久化本轮对话到章节（保留最近 60 条）
    chDoc.discussions.push({
      role: 'user',
      content: userMessage,
      selection,
      intent: mode,
      createdAt: new Date(),
    });
    chDoc.discussions.push({
      role: 'assistant',
      content: parsed.content,
      intent: mode,
      editMode: parsed.editMode,
      editText: parsed.editText,
      patches: parsed.patches,
      diagnostics,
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
    if (!content) throw new HttpError(400, '本章还没有正文，无法提炼摘要（可以先写几句，或用「AI 助手 → 按细纲写整章」）');
    const clipped = clipHeadTail(content, 14000, 0.3);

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
            '请用 100—200 字写本章摘要：交代发生了什么、关键转折、人物状态变化、结尾留下的钩子（如正文很长，必须覆盖章末最后发生的事）。不要评价文笔，不要分点，不要小标题，直接输出摘要正文。',
        },
      ],
      temperature: 0.5,
      maxTokens: 700,
      disableThinking: true,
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
      `你是长篇历史小说《${p.title}》的人物设定大师，擅长塑造鲜活有烟火气的群像。时代：${p.era || '以本书设定为准'}。` +
      (p.logline ? `本书主线：${String(p.logline).slice(0, 180)}。` : '') +
      '铁律：名字必须严格符合本书时代与当前场景的地域命名习惯，绝不串朝代、绝不带网文烂俗感；身份、职业、口音贴合当前场景时空；不得与已有人物重名或冲突；' +
      '**拒绝写简历式木头人！** 哪怕路人也要给“一个鲜活小私心/口头禅 + 一个具体的职业标志动作/物件”；配角与主角团必须写出**有趣的人性反差**，以及为什么会和主角形成化学反应！只输出 JSON，不要解释。';

    const user =
      `【当前场景／剧情】（用于让人物自然出现，不要偏离）\n${chapterNo ? '章节：' + chapterNo + '\n' : ''}${sceneClipped || '（无，请按当前卷次与时代背景自然设计）'}\n\n` +
      `【本作已有的人物（用于避重名、对齐设定）】\n${existing || '（尚无）'}\n\n` +
      `【作者要求】\n人物类型：${kind}\n` +
      (roleNeed ? `作者对该人物的作用／定位：${roleNeed}\n` : '') +
      `\n【该类型的人物要求】${CHARACTER_KIND_GUIDE[kind]}\n\n` +
      '请输出一个 JSON 对象，字段如下（字符串都要简洁、具体、可落地）：\n' +
      '{"name":"姓名（符合时代命名，2—3 字为主，路人可用带职业的浑名）",' +
      '"alias":"字号／别称（可空）",' +
      '"role":"身份／职业（简洁具体）",' +
      '"camp":"阵营／归属（按当前场景所属地域、势力或行当填写）",' +
      '"status":"在场",' +
      '"age":"年龄（数字，如 40）",' +
      '"appearance":"外貌／标志物（1 句，给一个可记住的细节）",' +
      '"personality":"性格（1 句）",' +
      '"relations":"人物关系（一句话，或「无」；主角团要写明与主角／他人的关系）",' +
      '"firstChapter":"首次出场（填「第N章 标题」或「第N章」，按当前场景判断）",' +
      '"tags":"标签（逗号分隔）",' +
      '"notes":"作者备注（这个人物在剧情里怎么用、何时退场或成长，1 句）"}';

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.7,
      maxTokens: 900,
      json: true,
      disableThinking: true,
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

/* 时间锚点：同步/提取时间线时，防止正文没写明年份的章节被错记成开篇年份（覆盖唐/宋/元/明/清常见年号与公元纪年）。
 * 汇总：本章细纲明确年号 → 上一章快照/时间线结束时间 → 最近前文明确年份 → 全书开篇时间 */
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
    if (y) {
      prevYear = `${y}（${c.title || '第' + (i + 1) + '章'}）`;
      break;
    }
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

async function syncOneChapter(project, ch, charNames, anchorText = '') {
  const hasContent = !!(ch.content || '').trim();
  const srcText = hasContent ? ch.content : ch.summary || ch.outline || '';
  const source = hasContent ? '正文' : '摘要';
  const hash = sha1Short(source + '|' + srcText);
  const old = await Timeline.find({ projectId: project._id, chapterId: ch.id, source: { $in: ['正文', '摘要'] } });
  if (old.length && old.every((t) => t.sourceHash === hash)) {
    return { chapterId: ch.id, title: ch.title, status: 'skipped', created: 0, events: [] };
  }
  const clipped = clipHeadTail(srcText, 8000, 0.3);
  const system =
    `你是长篇历史小说《${project.title}》的时间线编辑。${project.era ? '时代：' + project.era + '。' : ''}` +
    '你的任务：从给定章节文本中提取“故事时间线事件”，只输出 JSON，不要解释。';
  const prompt =
    `章节：${ch.title}\n文本类型：${hasContent ? '正文' : '章节摘要 / 细纲'}\n<<<文本开始>>>\n${clipped}\n<<<文本结束>>>\n` +
    (charNames ? `主要人物名单（characters 字段优先使用这些名字）：${charNames}\n` : '') +
    (anchorText ? `时间锚点（date 必须顺着它往后推，正文没写年份就沿用锚点年号+本章月份，严禁默认写开篇年份）：${anchorText}\n` : '') +
    '请提取 1—3 条最重要的故事事件（若文本只有开场氛围没有明确事件，可只提 1 条概括）。返回 JSON 对象：\n' +
    '{"events":[{"date":"故事内时间（顺延时间锚点，使用本书朝代年号与月份；未提及具体日期也要写「锚点年号+本章出现的月份/季节」）","title":"事件标题（12—24 字）","place":"地点（可空）","characters":"涉及人物（逗号分隔，尽量用名单里的名字）","content":"一句话事件描述（30—80 字）"}]}\n' +
    '要求：只写文本里真实发生或明确计划的事，不推断后续；不要重复；只输出 JSON。';
  const out = await chat({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    temperature: 0.3,
    maxTokens: 1200,
    json: true,
    disableThinking: true,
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
    const projectJson = p.toJSON();
    const anchorOf = new Map(
      data.chapters.map((c, i) => [c.id, buildTimeAnchor(projectJson, data.chapters, i, data.timeline)])
    );

    // 并发 3 的小池子
    const results = [];
    let cursor = 0;
    async function worker() {
      while (cursor < valid.length) {
        const ch = valid[cursor++];
        try {
          results.push(await syncOneChapter(p, ch, charNames, anchorOf.get(ch.id) || ''));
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
    const hasSnap = !!(ch.stateSnapshot && typeof ch.stateSnapshot === 'object');
    const hasSum = !!String(ch.summary || '').trim();
    if (tlSynced && hasSnap && hasSum && body.force !== true) {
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

    // 长章按“头 + 尾”取样：摘要/人物状态变化/时间线/快照必须覆盖章末，不能只看开头
    const clipped = clipHeadTail(srcText, 10000, 0.3);
    const oldSummary = String(ch.summary || '').trim();
    const curIdx = data.chapters.findIndex((c) => c.id === ch.id);
    const anchorText = buildTimeAnchor(p.toJSON(), data.chapters, curIdx, data.timeline);

    const system =
      `你是长篇历史小说《${p.title}》的设定与大纲同步编辑。` +
      (p.era ? '时代：' + p.era + '。' : '') +
      '你的任务：读完本章正文，把新出现的剧情与人物整理成可写回数据库的结构化结果。铁律：' +
      '只写正文里真实发生或明确交代的事，不推断后续、不编造；' +
      '新增人物只列本章首次出现、且不在「已有人物名单」里的人；' +
      '人物状态变化只列名单里确有、且本章发生了明确状态变化（如死亡、离场、身份改变）的人，name 必须与名单完全一致；' +
      '事件 date 必须顺着时间锚点往后推，严格使用本书当前朝代年号，不得把年代写回开篇年份或错用其他朝代年号；' +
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

    const out = await chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      temperature: 0.35,
      maxTokens: 3000,
      json: true,
      disableThinking: true,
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
      // 过滤明显不是人名/别名的群体或描述性条目（如「鸡笼奸细（三人）」「众水手」）
      if (/[（(]/.test(name) || /(等人|众人|人们|一伙|一帮|数人|多人|三人|两人|四人|手下|喽啰|官兵|路人|百姓|难民)$/.test(name)) continue;
      if (existingChars.some((c) => c.name === name)) continue;
      // 近名去重：避免「巧儿」「崔源之弟」这类与已建档人物重名/包含关系的条目重复建档
      if (existingChars.some((c) => c.name.length >= 2 && name.length >= 2 && (c.name.includes(name) || name.includes(c.name)))) continue;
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
      // 死亡不可逆：全书回填同步时，早期章节不能把已死亡人物改回在场/离场
      if (['在场', '离场', '死亡'].includes(cu.status) && !(target.status === '死亡' && cu.status !== '死亡')) patch.status = cu.status;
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

    // 5) 剧情影响提示 → 记忆库（剧情决策）；全书批量回填时可传 skipMemory 避免塞入大量「自动同步」记忆
    const outlineImpact = String(obj.outlineImpact || '').trim();
    let memDoc = null;
    if (outlineImpact && outlineImpact !== '无' && body.skipMemory !== true) {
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
          anchorText,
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
    if (!title) throw new HttpError(400, '请先填「资料标题」或关键词（如重要历史事件、制度、人物或地名），AI 会按它检索真实史料并完善');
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

    const stEnrich = getProjectStyleCache(p._id) || (await getProjectStyle(p._id, p));
    const system =
      `你是历史小说《${p.title}》的考据与写作军师（时代：${p.era || '以本书设定为准'}；基调：${stEnrich.tone || stEnrich.genre || '历史写实'}），负责把作者给的一条简短线索扩充成**既能核对史实、又能直接搬进正文写爽写趣**的高密度考据卡！` +
      (p.logline ? `本书主线：${String(p.logline).slice(0, 220)}。` : '') +
      '铁律：只依据下方「参考资料」与公认史实；严格限定在本书时代与世界观内，绝不串入其他朝代的器物、制度或书目；严禁编造不存在的史籍名、卷数、页码或虚假年份；参考资料之间有出入需注明；无法确认的细节写「（待核）」。重点挖掘能给本书主角当刀使、能制造反差喜剧或当众破局名场面的实战切口！只输出 JSON。';
    const user =
      `【作者输入】\n资料标题 / 主题：${title}\n作者已写的简介 / 草稿（可能为空）：${brief || '（空）'}\n` +
      (hintCat ? `作者预选分类：${hintCat}\n` : '') +
      `\n【外部检索到的参考资料（真实来源，优先引用，可用「据参考1/2」标注）】\n${refBlock}\n\n` +
      `【本项目已有资料 / 设定（用于对齐小说口径，可参考引用）】\n${localBlock}\n\n` +
      '请输出一个 JSON 对象（字段如下）：\n' +
      '{"title":"资料标题（简洁规范，24 字以内）",' +
      '"category":"分类（只能从：史实·海战、史实·人物、史实·制度、史实·金融、考据·勋贵、素材、设定、其他 中选一个）",' +
      '"source":"来源（贴合本书时代的真实史籍出处或「中文维基百科·条目名」；多个用 / 分隔；没把握就写「公认史实整理（细数待核）」绝不瞎编）",' +
      '"tags":"标签（4—7 个，逗号分隔，便于写作台自动联想检索）",' +
      '"excerpt":"内容摘录（**500—900 字**，必须用换行分成四小段，干货密度拉满）：\\n一、【核心史实脉络】（时间/地点/人物/因果/结局，明确年份与「据参考1」或「（待核）」）\\n二、【制度与钱粮门道】（官私怎么收钱粮、怎么抽成、怎么打仗或卡脖子，拆清利益链）\\n三、【正文画面与行话细节】（物价参照、器物称谓、穿着礼节、可让读者一秒入戏的烟火质感）\\n四、【本书实战切入点】（贴合本书主线与时代，主角怎么借这事破局/筹资/治军/布局或制造反差，严禁写成百科复读机）",' +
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
      disableThinking: true,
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
