// 代码级硬校验 + 深度AI味/阅读趣味体检 + 标杆文风抽样 + 独立低温度审稿门禁 + 定向修稿 + 场间状态交接 + 结构化状态快照
import { chat, aiModels } from './ai.js';
import { countWords } from '../utils.js';
import { getProjectStyle, buildReviewSystem, buildRepairExtra } from './styleGuide.js';
import { crossRepeatHits, countTics, longSentences, findRelativeTimePhrases } from './bookLint.js';

function parseJsonSafe(raw) {
  const t = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(t);
  } catch (e) {
    const m = t.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch (e2) {
        return null;
      }
    }
    return null;
  }
}

/* 长文取样：保留「头 + 尾」，避免只喂前文导致章末高潮、结局状态与收束信息被截掉（长章漂移元凶之一） */
export function clipHeadTail(text, maxChars = 12000, headRatio = 0.3) {
  const s = String(text == null ? '' : text);
  if (!maxChars || s.length <= maxChars) return s;
  const head = Math.floor(maxChars * headRatio);
  const tail = Math.max(1, maxChars - head);
  return s.slice(0, head) + '\n……（中段略）……\n' + s.slice(-tail);
}

/* ================================================================
 * 1) 代码级确定性扫描（零 token，< 2ms）
 *    不指望 Prompt 自律：高频 AI 套话、现代违禁词、重复小动作、重复段落、疑似心理描写过长
 * ================================================================ */
const AI_CLICHES = [
  '深吸一口气', '倒吸一口凉气', '倒抽一口冷气', '倒抽了一口凉气', '眼神一凛', '目光一凝', '嘴角勾起', '嘴角微微上扬', '一抹冷笑',
  '空气仿佛凝固', '气氛骤然凝固', '难以言喻', '一切才刚刚开始', '这一刻，他终于',
  '命运的齿轮', '不由自主', '心中一紧', '心头一震', '眸色一沉',
  '瞳孔微缩', '骨节泛白', '某种意义上', '更是一场',
  '眼神一沉', '目光一冷', '眼中寒光一闪', '嘴角一勾',
  '深吸了一口气', '心念电转', '电光火石', '说时迟那时快',
  '脸色不由一变', '心中念头', '一股寒意', '一股暖流', '五味杂陈', '百感交集', '意味深长',
];

// 现代违禁词（注意：“东印度公司/荷兰东印度公司”等史实专名允许，现代公司用法由 MODERN_COMPANY_RE 单独拦截）
const MODERN_WORDS = [
  '集团', '股权', '股份制', 'CEO', 'CFO', 'COO', 'KPI', '现金流',
  '资金链', '流动性危机', '跨国企业', '报表', '财报', '审计报告', '降维打击', '赢麻了', '破产清算',
  '杠杆收购', '系统性风险', '底层逻辑', '赋能', '抓手', '闭环',
  '情绪价值', '割韭菜', '内卷', '画大饼', '下一秒',
];
const MODERN_COMPANY_RE = /(?:有限公司|股份公司|集团公司|跨国公司|开公司|上市公司|公司里|这家公司|那家公司)/g;
const SOFT_MODERN_WORDS = ['信息差', '心理预期', '概率', '效率', '预算'];

// 明确年代禁忌词（优先按章节所在年份判断，避免后期章回忆“天启二年旧事”时误报）
const ANACHRONISM_WATCH = [
  { token: '宽永通宝', maxYear: 1625, when: /天启[一二三四五]?年|162[0-5]/, severity: 'high', msg: '「宽永通宝」系 1626/1636 年后方铸，天启初年不可出现' },
  { token: '郑成功', maxYear: 1623, when: /天启[一二三]年|162[0-3]/, severity: 'high', msg: '郑成功 1624 年生，天启一至三年不可出场或提及大名' },
];

// 简易中文数字转整数（用于校验“X笔…Y笔…共Z笔/个”）
function cnNumToInt(s) {
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (s === '十') return 10;
  const m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? map[m[1]] : 1) * 10 + (m[2] ? map[m[2]] : 0);
  if (s.length === 1 && s in map) return map[s];
  return NaN;
}

// 人设标签口号化复读（避免把主角写成一个只会喊口号的标签）
const LEDGER_SLOGAN_RE = /(?:这笔账[^。！？\n]{0,10}(?:收定了|讨回来|算清了)|记账了|账归算盘|算赢这世道)/g;

/* ================================================================
 * 1b) 深度「AI 味」体检（词面套话 + 深层结构AI腔 + 句长分布比对）
 *     专抓：碎片回车装酷体、自问自答叙述腔、PPT清单排比、乒乓球捧哏对白、
 *     无信息量AI微操复读、酸腐AI烂喻、日期天气流水账开头、文艺金句式伪升华结尾。
 *     不再误伤正常中文对话、晚明市井语与接地气的土味比喻！
 * ================================================================ */
const ABSTRACT_NEIGHBOR = /(?:某种|说不出|无法形容|难以言喻|整个世界|有什么东西|内心深处|气氛凝重|空气里弥漫)/;

// 酸腐/烂俗 AI 比喻（区别于“像掺沙糙米/像拉锯/像秤砣落砖”这类接地气土味比喻）
const CLICHE_SIMILE_RE =
  /(?:像绷紧的弓弦|像无形的利剑|像一把.*利剑|像一颗石子投入|像被抽干了|像泼豆子|像倒豆子|冷得像石头|白得像纸|仿佛整个世界|宛如一座|犹如一把|好似一柄|仿佛要将[^，。！？]{1,8}吞噬|像一头[^，。！？]{1,6}猛兽|像一张无形的网|像一排沉默的棺材)/g;

// 无信息量 AI 表演模板动作
const AI_TIC_RE =
  /(?:看了很久|听了一会儿|听了很久|停了停|停住手|闭上眼[，,]?又睁开|慢慢皱起(?:了)?眉|皱了皱眉|拍了拍手上的灰|把算盘归位|低声念了一句|冷笑了一声|沉默了(?:片刻|一瞬|两息|三息)|站起身[，,]?走到|抬头看了一眼|几不可(?:察|见|闻)|嘴角(?:微微)?(?:一动|一扯|勾|翘)|挑了挑眉)/g;

// 日期天气流水账开篇（无即时动作/冲突）
const DULL_OPEN_WEATHER_RE = /(?:天还没亮|春寒|寒风|海风带着|夜色(?:深沉|如墨)|冷风|晨雾|夕阳西下|天色渐暗|微风拂过|雨越下越)/;
const SHARP_OPEN_ACTION_RE = /[“"「]|(?:砸|踹|拍|摔|掀|劈|刺|撞|攥|扣|泼|骂|喝|喊|啐|血|棺|刀|枪|契|账|银)/;
const SOUND_OPEN_RE = /^[“"「]?(?:咚|啪|砰|轰|咔嚓|哗啦|咣当|哐当|当啷|铮|呛啷|噗通|扑通|吱呀)[！!。…\s]{0,3}[”"」]?(?:$|一声|地)/;

// 文艺金句式伪升华结尾
const APHORISM_END_RE =
  /(?:才刚(?:刚)?开始|真正的[^。！？\n]{1,12}(?:开始|较量|序幕)|属于[^。！？\n]{1,10}的[^。！？\n]{1,8}开始|命运的?齿轮|序幕|棋局|算是有了[^。！？\n]{1,8}[。，,]?\s*可这[^。！？\n]{1,8}(?:却还差|里)|没人[^。！？\n]{1,10}[。，,]?\s*可[^。！？\n]{1,10}有人|却连一个[^。！？\n]{1,14}都没有|这一切[^。！？\n]{0,12}(?:开始|结束)|风[^。！？\n]{0,8}吹过[^。！？\n]{0,8}仿佛|夜色[^。！？\n]{0,8}沉)/;

// 深层中文 AI 味特征
const TRANSLATIONESE_RE =
  /(?:当[^，。！？\n]{3,16}的时候|在[^，。！？\n]{3,14}的同时|随着[^，。！？\n]{2,12}的推移|一种难以[^，。！？\n]{1,8}的|换句话说|值得一提的是|毫无疑问|归根结底|事实上|某种程度上|从某种意义)/g;
const FILLER_ADVERBS_RE =
  /(?:缓缓地|轻轻地|微微地|静静地|淡淡地|深深地|慢慢地|悄然|分外|异常地|明显地|不由分说地)/g;
const AI_TRIADS_RE =
  /(?:既[^，。！？\n]{2,14}[，,]?\s*又[^，。！？\n]{2,14}[，,]?\s*(?:更|还)|不仅[^，。！？\n]{2,16}[，,]?\s*而且[^，。！？\n]{2,16}[，,]?\s*(?:更|还))/g;
const TELLING_RE =
  /(?:这意味着|这说明了?|这恰恰说明|他知道[，,][^。！？\n]{6,26}|他明白[，,][^。！？\n]{6,26}|他清楚[，,][^。！？\n]{6,26}|换作旁人[，,])/g;

/* ================================================================
 * 四大文风 / 去 AI 味策略预设（供写作、戏剧重塑、润色与排演切换）
 * ================================================================ */
export const STYLE_PRESETS = {
  ming_craft: {
    id: 'ming_craft',
    label: '本书招牌·烟火冷幽默',
    desc: '硬核考据 × 冷幽默反差 × 写实烟火白描（默认）',
    prompt:
      '\n\n【本轮文风策略：本书招牌·烟火冷幽默】\n' +
      '- 用精准动词 + 贴合本书时代的烟火物件 + 接地气的土味比方写实推进；在硬核博弈与险局里穿插冷幽默反差与市井损话；对话占 28%—42%，句句带动作与潜台词。',
  },
  plainspoken: {
    id: 'plainspoken',
    label: '极致白描脱水',
    desc: '砍光副词泡沫与心理独白，冷硬如刀（适合危机/清算/搏杀/战事章）',
    prompt:
      '\n\n【本轮文风策略：极致白描脱水】\n' +
      '- 砍掉“缓缓地/轻轻地/微微地/淡淡地/深深地/悄然”等副词泡沫，全部换成精准单字或双字动词（按、掀、扣、啐、拧、掂、砸）；\n' +
      '- 严禁“他知道…/这意味着…/这说明…”式的旁白总结，只呈现动作、物件、声响与对话；句式短劲干脆，段落扎实不碎。',
  },
  banter_rich: {
    id: 'banter_rich',
    label: '市井群像损话',
    desc: '高密度鲜活群像互怼、底层小聪明与错位喜剧（适合酒肆/码头/军营/讲价/收人章）',
    prompt:
      '\n\n【本轮文风策略：市井群像损话（强对话流）】\n' +
      '- 对话占比拉高至 38%—50%，每个小人物都要带着自己的小算盘、口头禅和占便宜动作抢戏；\n' +
      '- 多写“嘴上嫌弃、手里算清”“明面赔笑、暗里下套”的错位交锋与市井损话，彻底消灭呆板汇报感。',
  },
  high_tension: {
    id: 'high_tension',
    label: '密室高压智斗',
    desc: '密闭空间对峙、信息差层层剥皮、筹码与规则步步紧逼（适合对账/谈判/掀桌章）',
    prompt:
      '\n\n【本轮文风策略：密室高压智斗】\n' +
      '- 聚焦狭小空间内的目光、手势、器物与停顿，一问一逼层层剥皮；对手绝不轻易认怂，必须先装傻、再搬靠山、再反咬一口，最后被主角用硬事实、筹码或规则死穴钉死；\n' +
      '- 节奏紧迫，绝不插播无关景物与拖沓回忆，每两百字把筹码或危险再抬高一格。',
  },
  cool_payoff: {
    id: 'cool_payoff',
    label: '强爽点·花式反杀',
    desc: '按本书专属爽点轮换兑付（商战/工艺/治军/律法/护短即时落地），绝不憋屈、绝不套路化',
    prompt:
      '\n\n【本轮文风策略：强爽点·花式反杀】\n' +
      '- 严禁憋屈忍气、严禁把主角写回无助受气包、严禁只靠空口嘴炮或凭空变钱翻盘！必须按本书设定用具体可感的硬手段当场立威或拿到实利；\n' +
      '- 放大“先质疑/嘲讽 → 实物/实招/武力落地 → 旁观众人震服/对手当场破防 → 拿走实权或真钱粮”的爆款爽感四拍，让读者看得解气痛快！',
  },
};

export function getStylePreset(id, style = null) {
  const preset = STYLE_PRESETS[id] || STYLE_PRESETS.ming_craft;
  if (!style) return preset;
  const tone = style.tone || style.genre || '本书调性';
  const cool = (style.coolPoints || []).join(' / ') || '具体实利与局面推进';
  const min = style.chapterWords || 2200;
  const max = (style.targetWords || 2800) + 400;
  if (preset.id === 'ming_craft') {
    return {
      ...preset,
      prompt:
        '\n\n【本轮文风策略：本书招牌·烟火冷幽默】\n' +
        `- 用精准动词 + ${tone} + 接地气的土味比方写实推进；在硬核博弈与险局里穿插冷幽默反差与错位趣味；对话占 28%—42%，句句带动作与潜台词。`,
    };
  }
  if (preset.id === 'cool_payoff') {
    return {
      ...preset,
      prompt:
        '\n\n【本轮文风策略：强爽点·花式反杀】\n' +
        `- 严禁憋屈忍气、严禁把主角写回无助受气包、严禁只靠嘴炮或凭空变钱翻盘！必须用具体可感的硬手段当场立威或拿到实利（${cool}）；\n` +
        `- 放大「先质疑/嘲讽 → 实物/实招落地 → 旁观众人震服/对手当场破防 → 拿走实权或真钱粮」的爆款爽感四拍，单章写足 ${min}—${max} 字。`,
    };
  }
  return preset;
}

function stripDialogues(s) {
  return String(s || '')
    .replace(/“[^”]*”/g, '')
    .replace(/「[^」]*」/g, '')
    .replace(/"[^"]*"/g, '');
}

function splitParagraphs(text) {
  return String(text || '')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p && !/^[-—=*#]{3,}$/.test(p));
}

function isDialoguePara(p) {
  return /[“"「].+[”"」]/.test(p);
}

function aiFlavorScan(text, sampleRuns) {
  const src = String(text || '');
  const hits = [];
  const add = (severity, type, token, count, msg) => hits.push({ severity, type, token, count, msg });

  const paras = splitParagraphs(src);
  const narr = paras.filter((p) => !isDialoguePara(p));

  // 1) 词面 AI 套话
  const seen = new Set();
  for (const phrase of AI_CLICHES) {
    const cnt = src.split(phrase).length - 1;
    if (cnt > 0 && !seen.has(phrase)) {
      seen.add(phrase);
      add(cnt >= 2 ? 'high' : 'med', 'cliches', phrase, cnt, `AI 套话「${phrase}」×${cnt}`);
    }
  }

  // 2) 破折号解释句 / 「不是…而是…」/ PPT清单排比体
  const dashExpl = (src.match(/——[^。！？\n]{1,28}/g) || []).length;
  if (dashExpl >= 4) {
    add(dashExpl >= 8 ? 'high' : 'med', 'sentence', '破折号', dashExpl, `破折号解释/装深沉句 ${dashExpl} 处（手写章通常 ≤3 处）`);
  }
  const bulletDashParas = paras.filter((p) => /^——/.test(p)).length;
  if (bulletDashParas >= 2) {
    add(bulletDashParas >= 3 ? 'high' : 'med', 'outline_list', '破折号清单段', bulletDashParas, `「——」领起的清单/大纲式独段 ${bulletDashParas} 处（把小说写成了要点提纲）`);
  }
  const pureNarration = stripDialogues(src);
  const contrast = (pureNarration.match(/不是[^。！？\n]{1,30}?[，]?\s*而是|没有[^。！？\n]{1,24}?[，]?\s*而是|不[是在][^。！？\n]{1,20}?，是/g) || []).length;
  if (contrast >= 3) {
    add(contrast >= 5 ? 'med' : 'low', 'sentence', '不是…而是', contrast, `叙述中「不是…而是…」句式 ${contrast} 处（AI 腔偏重）`);
  }

  // PPT/序号汇报体：第一笔/第二笔/第三笔 或 连续3段同构排比汇报
  const ordinalHeaders = narr.filter((p) => /^(?:第[一二三四五六]|头一|再一|最[上中下底])(?:笔|件|样|层|步|头|边|底下)/.test(p)).length;
  let parallelRuns = 0;
  for (let i = 0; i < narr.length - 2; i++) {
    const a = narr[i];
    const b = narr[i + 1];
    const c = narr[i + 2];
    const sameHead2 = a.slice(0, 2) === b.slice(0, 2) && b.slice(0, 2) === c.slice(0, 2) && !/^[崔他她这那]/.test(a);
    const sameVerb =
      (a.includes('收了') && b.includes('收了') && c.includes('收了')) ||
      (a.includes('要的是') && b.includes('要的是') && c.includes('要的是')) ||
      (a.startsWith('再算') && b.startsWith('再算')) ||
      (a.startsWith('加上') && b.startsWith('加上'));
    if (sameHead2 || sameVerb) {
      parallelRuns++;
      i += 2;
    }
  }
  if (ordinalHeaders >= 3 || parallelRuns >= 1) {
    add('med', 'outline_list', 'PPT汇报体', ordinalHeaders + parallelRuns, `大纲/PPT式分条排比汇报（序号段 ${ordinalHeaders} 处、同构排比 ${parallelRuns} 组），应融进现场博弈与对话里`);
  }

  // 3) 碎片回车装酷体（DeepSeek 最常见结构性 AI 味：大量 ≤16 字非对话独段）
  const shortNarr = narr.filter((p) => p.length <= 16);
  const shortNarrRatio = shortNarr.length / Math.max(1, narr.length);
  let shortRun = 0;
  let maxShortRun = 0;
  for (const p of paras) {
    if (!isDialoguePara(p) && p.length <= 16) {
      shortRun++;
      maxShortRun = Math.max(maxShortRun, shortRun);
    } else {
      shortRun = 0;
    }
  }
  if (maxShortRun >= 4 || (narr.length >= 16 && shortNarrRatio > 0.30)) {
    const sev = maxShortRun >= 5 || shortNarrRatio > 0.42 ? 'high' : 'med';
    add(
      sev,
      'staccato',
      '碎片回车体',
      shortNarr.length,
      `碎片回车装酷段过多：≤16字独段 ${shortNarr.length} 处（占叙事段 ${Math.round(shortNarrRatio * 100)}%，最长连出 ${maxShortRun} 段），读着像大纲断句而非小说`
    );
  }

  // 4) 自问自答 / 设问推进腔（引号外叙述频繁打问号）
  const narrQuestions = (pureNarration.match(/[？?]/g) || []).length;
  if (narrQuestions >= 4) {
    add(
      narrQuestions >= 7 ? 'high' : 'med',
      'self_qa',
      '自问自答腔',
      narrQuestions,
      `旁白自问自答 ${narrQuestions} 处（AI 思考过程外泄，应改成人物对话试探或直接干脆的行动）`
    );
  }

  // 5) 乒乓球捧哏对白（连续 6+ 行无动作神态穿插的极短纯对话，不误伤干脆利落的短交锋）
  let ppRun = 0;
  let maxPpRun = 0;
  let ppStreaks = 0;
  for (const p of paras) {
    const bareQuote = /^[“"「][^”"」]{1,22}[”"」]$/.test(p);
    const outside = stripDialogues(p).replace(/[\s，。？！、：；…]/g, '');
    const thinQuote = isDialoguePara(p) && outside.length <= 4 && p.length <= 22;
    if (bareQuote || thinQuote) {
      ppRun++;
      if (ppRun === 6) ppStreaks++;
      maxPpRun = Math.max(maxPpRun, ppRun);
    } else {
      ppRun = 0;
    }
  }
  if (maxPpRun >= 6) {
    add(
      maxPpRun >= 8 || ppStreaks >= 2 ? 'high' : 'med',
      'pingpong',
      '捧哏问答对白',
      maxPpRun,
      `连续 ${maxPpRun} 行无神态动作穿插的极短一问一答（像捧哏念台本，需给配角加上小算盘、动作与潜台词）`
    );
  }

  // 6) 无信息量 AI 表演微操复读
  const ticMatches = src.match(AI_TIC_RE) || [];
  if (ticMatches.length >= 5) {
    add(
      ticMatches.length >= 8 ? 'high' : 'med',
      'ai_tics',
      'AI微操复读',
      ticMatches.length,
      `无信息量动作模板（看了很久/停了停/冷笑了一声/皱眉/拍灰/归位算盘等）复读 ${ticMatches.length} 次`
    );
  }

  // 7) 酸腐 AI 烂喻（允许接地气的晚明土味比喻，排除“好像/不像/像样/像话”等非比喻词）
  const clicheSimiles = src.match(CLICHE_SIMILE_RE) || [];
  if (clicheSimiles.length >= 1) {
    add(clicheSimiles.length >= 2 ? 'med' : 'low', 'simile', 'AI烂喻', clicheSimiles.length, `陈词/酸腐 AI 比喻 ${clicheSimiles.length} 处（如「${clicheSimiles[0]}」），请换成接地气白描或市井土味比方`);
  }
  const cleanForSimile = pureNarration.replace(/(?:好像|不像|像样|像话|肖像|画像|塑像)/g, '');
  const allSimiles = (cleanForSimile.match(/(?:像|好似|犹如|宛如|如同|活像)[^，。！？\n]{1,14}/g) || []).length;
  if (allSimiles > 8) {
    add('med', 'simile', '比喻过密', allSimiles, `明喻达 ${allSimiles} 处偏密（全章建议 ≤7 处，多用具体白描动作）`);
  }

  // 8) 空泛抽象心理句
  const abstractHits = narr.filter((p) => p.length >= 12 && ABSTRACT_NEIGHBOR.test(p)).length;
  const absRatio = abstractHits / Math.max(1, narr.length);
  if (absRatio > 0.16 || abstractHits >= 10) {
    add(absRatio > 0.26 || abstractHits >= 18 ? 'med' : 'low', 'abstract', '空泛句', abstractHits, `空泛/抽象心理句 ${abstractHits} 段（占叙事段 ${Math.round(absRatio * 100)}%）`);
  }

  // 9) 「他/她」连续起句（按全章句数比例归一化，不误伤长章） & 段首同人名连用
  const totalSents = Math.max(1, (src.match(/[。！？]/g) || []).length);
  const heHe = (src.match(/(?:^|[。！？\n])\s*[他她][^。！？\n]{0,40}[。！？]/g) || []).length;
  const heRatio = heHe / totalSents;
  if (heHe >= 12 && heRatio > 0.16) add(heRatio > 0.24 ? 'med' : 'low', 'subject', '他/她', heHe, `「他/她」起句 ${heHe} 次（占 ${Math.round(heRatio * 100)}%）偏多`);

  const headNames = paras.map((p) => {
    const m = p.match(/^([\u4e00-\u9fff]{2,3})(?:的|把|没|不|站|走|看|抬|伸|笑|一|听|闭|坐|蹲)/);
    return m ? m[1] : '';
  });
  let nameRun = 1;
  let maxNameRun = 1;
  for (let i = 1; i < headNames.length; i++) {
    if (headNames[i] && headNames[i] === headNames[i - 1]) {
      nameRun++;
      maxNameRun = Math.max(maxNameRun, nameRun);
    } else nameRun = 1;
  }
  if (maxNameRun >= 4) add('med', 'rhythm', '段首同型', maxNameRun, `连续 ${maxNameRun} 段用同一个人名起笔（段首应在动作/物件/对白/环境间切换）`);

  // 10) 段落节奏失衡（修复旧版 sd < avg * 0.62 的误杀 bug，真正检测切碎过细或机械等长）
  if (paras.length >= 20) {
    const lens = paras.map((p) => p.length);
    const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
    const sd = Math.sqrt(lens.reduce((a, b) => a + (b - avg) ** 2, 0) / lens.length);
    const cv = sd / Math.max(1, avg);
    if (avg < 29) {
      add('med', 'rhythm', '段落过碎', Math.round(avg), `全章平均每段仅 ${Math.round(avg)} 字（切得太碎太飘，应把同一动作链合成 50—95 字的扎实段落）`);
    } else if (cv < 0.36) {
      add('low', 'rhythm', '段落机械等长', Math.round(cv * 100), `段落长度过于整齐划一（离散度 ${Math.round(cv * 100)}%），缺乏长短错落呼吸感`);
    }
  }

  // 11) 日期天气流水账开篇 & 拟声词套路开头
  const head2 = paras.slice(0, 2).join(' ');
  if (head2 && DULL_OPEN_WEATHER_RE.test(head2) && !SHARP_OPEN_ACTION_RE.test(head2)) {
    add('med', 'dull_opening', '天气流水账开篇', 1, '开篇前两段在报日期/天气，缺冲突动作或反常物件（前三句就该把人拉进戏里）');
  }
  if (paras[0] && SOUND_OPEN_RE.test(paras[0])) {
    add('med', 'sound_opening', '拟声词套路开头', 1, `开篇用拟声词起手（「${paras[0].slice(0, 14)}」），AI套路感重，请改成人物动作、物件细节或对白自然切入`);
  }

  // 12) 文艺金句式伪升华结尾（排除带具体紧迫期限/冲突的破折号）
  const tail3 = paras.slice(-3).join('\n');
  const tailLast = paras.slice(-1)[0] || '';
  const urgentHook = /(?:来不及|今夜|明日|明早|三日|五日|十日|敲门|脚步声|火光|出事|拦住|动手)/.test(tailLast);
  const hasAphorism = APHORISM_END_RE.test(tail3) || (!urgentHook && /——[^。！？\n]{6,24}[。！]$/.test(tailLast));
  if (hasAphorism) {
    add('high', 'aphorism_ending', '文艺金句收尾', 1, '章末出现文艺金句/总结升华式收尾（AI味极重！应改为突发异变、动作定格或带刺短话）');
  }

  // 12c) 章末无谓呻吟/心理独白（事件已收束，结尾又补叹气/感慨/决心/心理总结）
  const tailOnly = tailLast.replace(/^[“"「].*[”"」]$/s, '').trim();
  const isSighEnd =
    tailOnly.length > 0 &&
    !/[”"」]/.test(tailLast) &&
    /(?:叹了口气|长长?地?叹了一口?气|长叹一声|不由(?:得)?感慨|心里(?:却|早|很)?(?:清楚|明白|知道)|他(?:自己)?(?:心里)?(?:清楚|明白|知道)[，,]|这世道|这条路.{0,8}(?:还长|漫长|远)|只(?:盼|希望|盼着|愿)|或许吧|也许吧|接下来.{0,8}(?:就看|只能|还有)|真正的.{0,10}(?:才刚|还在后头))/.test(tailOnly);
  if (isSighEnd) {
    add('med', 'ending_sigh', '章末无谓呻吟', 1, `章末补了一句无谓的叹气/感慨/心理独白（「${tailOnly.slice(0, 26)}…」），事件落定就收，应停在具体动作、异变或带刺短话上`);
  }

  // 12b) 翻译腔/报告腔 + 副词泡沫 + 强行三连递进 + 旁白替读者下结论（Humanizer-zh / plainspoken-writing）
  const transHits = pureNarration.match(TRANSLATIONESE_RE) || [];
  if (transHits.length >= 2) {
    add(transHits.length >= 4 ? 'med' : 'low', 'translationese', '翻译/报告腔', transHits.length, `翻译腔/报告腔 ${transHits.length} 处（如「${transHits[0]}」），应改成地道中式白描短句`);
  }
  const advHits = pureNarration.match(FILLER_ADVERBS_RE) || [];
  if (advHits.length >= 5) {
    add(advHits.length >= 9 ? 'med' : 'low', 'filler_adverbs', '副词泡沫', advHits.length, `副词泡沫（缓缓地/轻轻地/微微地/极其/格外等）${advHits.length} 处，建议直接换精准动词`);
  }
  const triadHits = pureNarration.match(AI_TRIADS_RE) || [];
  if (triadHits.length >= 2) {
    add('low', 'ai_triads', '三连排比', triadHits.length, `强制三连递进句式（既…又…更…）${triadHits.length} 处`);
  }
  const tellingHits = pureNarration.match(TELLING_RE) || [];
  if (tellingHits.length >= 3) {
    add(tellingHits.length >= 5 ? 'med' : 'low', 'telling', '旁白下结论', tellingHits.length, `旁白替读者下结论（这意味着/他知道，/他明白，）${tellingHits.length} 处，应用动作和对话演出来`);
  }
  const ledgerSlogans = src.match(LEDGER_SLOGAN_RE) || [];
  if (ledgerSlogans.length >= 2) {
    add(ledgerSlogans.length >= 3 ? 'med' : 'low', 'label_spam', '人设标签硬套', ledgerSlogans.length, `硬套“这笔账/记账/账归算盘/翻黑账簿”等口号 ${ledgerSlogans.length} 处（主角精于数字与金融应通过看穿价差、损耗与底牌自然流露，不必反复喊“账”）`);
  }

  // 13) 与标杆文风样本句长分布比对
  const sampleDist = Array.isArray(sampleRuns) && sampleRuns.length ? sampleRuns : null;
  let styleDiff = null;
  if (sampleDist) {
    const sents = src.split(/[。！？\n]+/).map((x) => x.replace(/\s/g, '')).filter((x) => x.length >= 4);
    const hist = (arr) => {
      const b = [0, 0, 0, 0, 0];
      const cuts = [12, 20, 30, 45];
      for (const x of arr) {
        let i = 0;
        while (i < cuts.length && x.length >= cuts[i]) i++;
        b[i]++;
      }
      const n = arr.length || 1;
      return b.map((x) => x / n);
    };
    if (sents.length >= 25) {
      const mine = hist(sents);
      const d = 0.5 * mine.reduce((a, v, i) => a + Math.abs(v - (Number(sampleDist[i]) || 0)), 0);
      styleDiff = Math.round(d * 100);
      if (d > 0.22) {
        add(d > 0.30 ? 'med' : 'low', 'style', '句长漂移', styleDiff, `句长分布与本书标杆章偏差 ${styleDiff}%（短句/长句呼吸感不像同一支笔）`);
      }
    }
  }

  // 综合扣分（结构性 AI 味权重高于零星词汇）
  let rulePenalty = 0;
  const clicheN = hits.filter((h) => h.type === 'cliches').reduce((a, h) => a + h.count, 0);
  rulePenalty += Math.min(28, clicheN * 5);

  const structuralWeights = {
    staccato: { high: 16, med: 9, low: 4 },
    self_qa: { high: 14, med: 8, low: 4 },
    pingpong: { high: 14, med: 8, low: 4 },
    outline_list: { high: 12, med: 8, low: 4 },
    ai_tics: { high: 12, med: 7, low: 3 },
    aphorism_ending: { high: 12, med: 8, low: 4 },
    ending_sigh: { high: 10, med: 6, low: 3 },
    dull_opening: { high: 8, med: 6, low: 3 },
    sentence: { high: 10, med: 6, low: 3 },
    abstract: { high: 10, med: 6, low: 3 },
    subject: { high: 8, med: 5, low: 2 },
    rhythm: { high: 10, med: 6, low: 3 },
    simile: { high: 8, med: 5, low: 3 },
    translationese: { high: 10, med: 6, low: 3 },
    filler_adverbs: { high: 8, med: 5, low: 2 },
    ai_triads: { high: 6, med: 4, low: 2 },
    telling: { high: 10, med: 6, low: 3 },
    label_spam: { high: 10, med: 6, low: 3 },
  };
  for (const [t, w] of Object.entries(structuralWeights)) {
    const matched = hits.filter((h) => h.type === t);
    if (!matched.length) continue;
    if (matched.some((h) => h.severity === 'high')) rulePenalty += w.high;
    else if (matched.some((h) => h.severity === 'med')) rulePenalty += w.med;
    else rulePenalty += w.low;
  }

  const abstractScore = Math.max(0, Math.min(100, Math.round(100 - Math.max(0, absRatio - 0.12) * 260)));
  const ruleScore = Math.max(0, 100 - rulePenalty);
  const styleScore = styleDiff == null ? null : Math.max(0, 100 - Math.round(styleDiff * 1.1));
  const parts = [ruleScore * 0.65, abstractScore * 0.18];
  if (styleScore != null) parts.push(styleScore * 0.17);
  const total = Math.round(parts.reduce((a, b) => a + b, 0) / (styleScore != null ? 1 : 0.83));
  const verdict = total >= 88 ? '像人写的' : total >= 74 ? 'AI 味偏浓' : 'AI 味很浓';

  return {
    score: total,
    verdict,
    ruleScore,
    abstractScore,
    styleDiff,
    styleScore,
    clicheCount: clicheN,
    abstractRatio: Math.round(absRatio * 100),
    heCount: heHe,
    dashCount: dashExpl,
    narrQuestions,
    shortNarrRatio: Math.round(shortNarrRatio * 100),
    maxShortRun,
    maxPingPongRun: maxPpRun,
    hits,
    highCount: hits.filter((h) => h.severity === 'high').length,
    medCount: hits.filter((h) => h.severity === 'med').length,
  };
}

/* ================================================================
 * 1c) 阅读趣味度零 Token 体检（专治“无错但无聊、没有翻页欲”）
 *     四个维度各 25 分：开篇抓力 / 对白活力 / 烟火感官 / 章末活钩子
 * ================================================================ */
const SENSORY_TOKEN_RE =
  /(?:糙米|油灯|菜油|桐油|铜钱|贯钱|绢帛|碎银|纹银|算盘|算珠|朱砂|账簿|借契|当票|馒头|米粥|咸菜|烧酒|粗茶|瓦盆|门槛|青砖|泥汤|血水|汗味|咸腥|霉味|油花|烟袋|草鞋|棉袄|麻绳|石灰|木桩|官道|码头|船板|潮水|灯笼|火折子|铁镐|药篓|松烟|狼毫|青衫|蓑衣|柴刀|门板|窗纸|荷叶|烤鱼|精糖|精盐|白糖|玻璃|香皂|焦炭|高炉|铁水|鼓风|风箱|炭火|火药|硝石|硫磺|燧发|火铳|火炮|红夷炮|硝烟|战船|桅杆|船坞|龙骨|炮眼|棱堡|珊瑚|礁石|铁链|蒸汽|锅炉|铁砧|铁锤|铁甲|长矛|横刀|弓弦|战马|马蹄|鼓角|旌旗|军粮|米袋|盐块|木牌|坞堡|营帐|篝火|酒囊|泥墙|城垛|箭矢|铁锅|粥桶|热气|发烫|发苦|刺鼻|黏腻|沙哑|噗嗤|哗啦|啪嗒|咚咚|噼啪|咔哒|啐|踹|砸|拍|掀|攥|瞪|咧嘴|撇嘴|缩脖子|咽口唾沫|额角青筋)/g;

const PASSIVE_END_RE = /(?:吹熄(?:了)?油灯|合衣(?:卧上|躺下)|躺回草垫|闭上眼|转身离去|背影消失|缓缓睡去|天边泛白)/;
const ACTIVE_HOOK_RE = /[“"「？！]|(?:来不及|不对|出事|拦住|敲门|脚步声|火光|喊|笑|冷笑|刀|血|账|死|船|官|三日|明日|今夜|明早|盯住|攥紧|推门|掀开)/;

export function detectEngagement(text) {
  const src = String(text || '').trim();
  const paras = splitParagraphs(src);
  const hanTotal = Math.max(1, (src.match(/[\u4e00-\u9fff]/g) || []).length);
  const strengths = [];
  const warnings = [];

  // 1) 开篇抓力 (0-25)
  const headText = paras.slice(0, 3).join('\n');
  let opening = 14;
  if (SHARP_OPEN_ACTION_RE.test(paras.slice(0, 2).join(' '))) opening += 8;
  if (/[“"「]/.test(headText)) opening += 3;
  if (DULL_OPEN_WEATHER_RE.test(paras.slice(0, 2).join(' ')) && !SHARP_OPEN_ACTION_RE.test(paras.slice(0, 2).join(' '))) {
    opening -= 9;
    warnings.push('开篇在报日期天气，前两段缺少冲突动作或反常细节');
  }
  if (paras[0] && SOUND_OPEN_RE.test(paras[0])) {
    opening -= 7;
    warnings.push('开篇用拟声词（「咚！」「啪！」等）套路起手，请改成人物动作、反常物件或带刺对白自然切入');
  }
  if ((paras[0] || '').length <= 12 && (paras[1] || '').length <= 18 && !isDialoguePara(paras[0] || '')) {
    opening -= 3;
  }
  opening = Math.max(4, Math.min(25, opening));
  if (opening >= 21) strengths.push('开篇入戏快');

  // 2) 对白活力与互动博弈 (0-25)
  const quoteChars = (src.match(/[“"「][^”"」]+[”"」]/g) || []).join('').length;
  const dialogueRatio = quoteChars / Math.max(1, src.length);
  const dlgParas = paras.filter(isDialoguePara);
  const groundedDlg = dlgParas.filter((p) => {
    const outside = stripDialogues(p).replace(/[\s，。？！、：；…]/g, '');
    return outside.length >= 6; // 对话夹带动作/神态/反应，非干瘪纯台词
  }).length;
  const groundedRatio = dlgParas.length ? groundedDlg / dlgParas.length : 0;

  let dialogue = 10;
  if (dialogueRatio >= 0.20 && dialogueRatio <= 0.48) dialogue += 8;
  else if (dialogueRatio >= 0.14 && dialogueRatio <= 0.56) dialogue += 4;
  else if (dialogueRatio < 0.12) {
    dialogue -= 4;
    warnings.push(`对话占比仅 ${Math.round(dialogueRatio * 100)}%，主角独角戏/旁白偏多，缺人与人交锋`);
  }
  if (groundedRatio >= 0.55) dialogue += 7;
  else if (groundedRatio >= 0.35) dialogue += 3;
  else if (dlgParas.length >= 8) {
    dialogue -= 4;
    warnings.push(`超 ${Math.round((1 - groundedRatio) * 100)}% 对话缺少动作神态穿插，容易像干念台词`);
  }
  dialogue = Math.max(4, Math.min(25, dialogue));
  if (dialogue >= 21) strengths.push('对话有动作交锋感');

  // 3) 烟火感官与具体动作密度 (0-25)
  const sensoryHits = src.match(SENSORY_TOKEN_RE) || [];
  const uniqSensory = new Set(sensoryHits).size;
  const sensoryPer1k = (sensoryHits.length * 1000) / hanTotal;
  let sensory = 8;
  if (sensoryPer1k >= 16) sensory += 11;
  else if (sensoryPer1k >= 10) sensory += 7;
  else if (sensoryPer1k >= 6) sensory += 3;
  else warnings.push('烟火细节与感官动词偏少，读起来偏干像梗概');
  if (uniqSensory >= 16) sensory += 6;
  else if (uniqSensory >= 10) sensory += 3;
  else warnings.push('意象和物件重复度偏高，缺少鲜活的吃食、器物或市井声色');
  sensory = Math.max(4, Math.min(25, sensory));
  if (sensory >= 21) strengths.push('烟火气与物件质感足');

  // 4) 章末活钩子 (0-25)
  const tailText = paras.slice(-3).join('\n');
  const tailLast = paras.slice(-1)[0] || '';
  let hook = 15;
  if (ACTIVE_HOOK_RE.test(tailText)) hook += 7;
  if (/[？?！!]|来不及|明日|三日|今夜/.test(tailText)) hook += 3;
  if (APHORISM_END_RE.test(tailText) || /——[^。！？\n]{4,24}[。！]$/.test(tailLast)) {
    hook -= 10;
    warnings.push('章末落在文艺金句总结上，缺少让人想点下一章的具体异变或悬念');
  } else if (PASSIVE_END_RE.test(tailLast) && !/[？?！!]|来不及/.test(tailText)) {
    hook -= 6;
    warnings.push('章末偏平（吹灯/躺下/闭眼收场），建议改成突发声响、新变故或带刺短话');
  }
  hook = Math.max(4, Math.min(25, hook));
  if (hook >= 21) strengths.push('章末钩子有拉扯感');

  const score = Math.max(0, Math.min(100, opening + dialogue + sensory + hook));
  const verdict = score >= 82 ? '有翻页欲' : score >= 68 ? '平淡偏干' : '枯燥像流水账';

  return {
    score,
    verdict,
    dialoguePct: Math.round(dialogueRatio * 100),
    groundedDlgPct: Math.round(groundedRatio * 100),
    sensoryPer1k: Math.round(sensoryPer1k * 10) / 10,
    dimensions: { opening, dialogue, sensory, hook },
    strengths,
    warnings,
  };
}

export function formatEngagement(eng) {
  if (!eng) return '（无）';
  const d = eng.dimensions || {};
  const lines = [
    `- 阅读趣味度：${eng.score} 分（${eng.verdict}）｜开篇 ${d.opening}/25 · 对白活力 ${d.dialogue}/25（对话${eng.dialoguePct}%，带动作${eng.groundedDlgPct}%）· 烟火感官 ${d.sensory}/25 · 章末钩子 ${d.hook}/25`,
  ];
  (eng.warnings || []).forEach((w) => lines.push(`  · [枯燥风险] ${w}`));
  return lines.join('\n');
}

/* ================================================================
 * 1d) 标杆文风抽样：只从高分精修/定稿章中抽取“完整连续名场面切片”，
 *     彻底杜绝把 AI 刚写的低分草稿当模板喂回给 AI（消灭近亲繁殖）！
 * ================================================================ */
function scoreSceneWindow(windowParas) {
  const joined = windowParas.join('\n\n');
  const len = joined.length;
  if (len < 220 || len > 580) return -999;
  const dlgRatio = ((joined.match(/[“"「][^”"」]+[”"」]/g) || []).join('').length) / len;
  const sensory = (joined.match(SENSORY_TOKEN_RE) || []).length;
  const pureNarr = stripDialogues(joined);
  const narrQ = (pureNarr.match(/[？?]/g) || []).length;
  const shortNarr = windowParas.filter((p) => !isDialoguePara(p) && p.length <= 16).length;
  const dashCnt = (joined.match(/——/g) || []).length;
  let s = 50;
  if (dlgRatio >= 0.22 && dlgRatio <= 0.55) s += 20;
  else if (dlgRatio >= 0.12) s += 8;
  else s -= 15;
  s += Math.min(24, sensory * 3);
  s -= narrQ * 10;
  s -= shortNarr * 6;
  s -= Math.max(0, dashCnt - 1) * 8;
  // 偏好带动作穿插的活对话
  const grounded = windowParas.filter((p) => isDialoguePara(p) && stripDialogues(p).trim().length >= 6).length;
  s += Math.min(18, grounded * 6);
  return s;
}

const STYLE_PROFILE_CACHE = new Map();
export function buildStyleProfile(chapters, { excludeId = '', sampleChars = 980 } = {}) {
  // 文风画像要做全章 AI 味+趣味扫描，很吃 CPU：同书同状态缓存复用（写/审/修多次调用只算一次）
  let sig = `${excludeId}|${sampleChars}|${(chapters || []).length}`;
  for (const c of chapters || []) sig += `|${(c && c.id) || ''}:${(c && c.updatedAt) || ''}:${(c && c.status) || ''}`;
  const hit = STYLE_PROFILE_CACHE.get(sig);
  if (hit) return hit;
  const result = buildStyleProfileUncached(chapters, { excludeId, sampleChars });
  if (STYLE_PROFILE_CACHE.size >= 12) STYLE_PROFILE_CACHE.clear();
  STYLE_PROFILE_CACHE.set(sig, result);
  return result;
}
function buildStyleProfileUncached(chapters, { excludeId = '', sampleChars = 980 } = {}) {
  const candidates = (chapters || []).filter(
    (c) => c && String(c.id || '') !== String(excludeId || '') && countWords(c.content || '') >= 1000
  );
  if (!candidates.length) return null;

  // 优先定稿/修订章；若数量不足则全量打分择优，严防低分AI草稿污染文风样本
  const finalized = candidates.filter((c) => c.status === '定稿' || c.status === '修订');
  const pool = finalized.length >= 4 ? finalized : candidates;

  const ranked = pool
    .map((c) => {
      const af = aiFlavorScan(c.content, null);
      const eng = detectEngagement(c.content);
      const rankScore = af.score * 0.55 + eng.score * 0.45;
      return { c, rankScore };
    })
    .sort((a, b) => b.rankScore - a.rankScore);

  const benchmarks = ranked.slice(0, Math.min(12, Math.max(3, ranked.length))).map((x) => x.c);

  const all = benchmarks.map((c) => String(c.content || '')).join('\n\n');
  const sents = all.split(/[。！？\n]+/).map((x) => x.replace(/\s/g, '')).filter((x) => x.length >= 4);
  const cuts = [12, 20, 30, 45];
  const hist = [0, 0, 0, 0, 0];
  for (const x of sents) {
    let i = 0;
    while (i < cuts.length && x.length >= cuts[i]) i++;
    hist[i]++;
  }
  const n = sents.length || 1;
  const histPct = hist.map((x) => Math.round((x / n) * 100));

  // 从 Top 标杆章中抽取 2 段完整的连续戏剧切片（每段 300-460 字），让模型看到真实的对白接茬与动作节奏
  const slices = [];
  for (const ch of benchmarks.slice(0, 6)) {
    const ps = splitParagraphs(ch.content);
    let bestWin = null;
    let bestScore = -999;
    for (let i = 1; i < ps.length - 4; i++) {
      let acc = [];
      let totalLen = 0;
      for (let j = i; j < Math.min(ps.length - 1, i + 9); j++) {
        acc.push(ps[j]);
        totalLen += ps[j].length;
        if (totalLen >= 300 && totalLen <= 470 && acc.length >= 4) {
          const sc = scoreSceneWindow(acc);
          if (sc > bestScore) {
            bestScore = sc;
            bestWin = acc.join('\n\n');
          }
          break;
        }
      }
    }
    if (bestWin && bestScore >= 55) {
      slices.push({ score: bestScore, text: bestWin });
    }
  }
  slices.sort((a, b) => b.score - a.score);
  const pickedSlices = slices.slice(0, 2).map((x, idx) => `【切片${idx + 1}】\n${x.text}`);
  let exemplar = pickedSlices.join('\n\n');
  if (!exemplar) {
    const paras = all.split(/\n+/).map((x) => x.trim()).filter((x) => x.length >= 24 && x.length <= 180);
    exemplar = paras.slice(0, 5).join('\n\n');
  }
  if (exemplar.length > sampleChars) exemplar = exemplar.slice(0, sampleChars).replace(/[^。！？\n”」]*$/, '');

  return {
    hist,
    histPct,
    avgSent: Math.round(sents.reduce((a, x) => a + x.length, 0) / n),
    shortPct: Math.round(((hist[0] + hist[1]) / n) * 100),
    longPct: Math.round(((hist[3] + hist[4]) / n) * 100),
    exemplar,
    sourceCount: benchmarks.length,
  };
}

export function detectAiFlavor(text, profile) {
  const total = profile && Array.isArray(profile.hist) ? profile.hist.reduce((a, b) => a + b, 0) || 1 : 1;
  return aiFlavorScan(text, profile && Array.isArray(profile.hist) ? profile.hist.map((x) => x / total) : null);
}

export function formatAiFlavor(af) {
  if (!af) return '（无）';
  const lines = [
    `- AI 味体检：${af.score} 分（${af.verdict}）｜结构规则 ${af.ruleScore} / 空泛 ${af.abstractScore}${af.styleScore != null ? ' / 文风样本 ' + af.styleScore : ''}`,
  ];
  af.hits.slice(0, 12).forEach((h) => lines.push(`  · [${h.severity}/${h.type}] ${h.msg}`));
  return lines.join('\n');
}

// 从快照时间/日期文本解析公元年（兼容“广明元年（880年）十二月”“天启二年”“1622年”）
const ERA_BASE_YEAR = { 天启: 1621, 崇祯: 1628, 康熙: 1662, 乾符: 874, 广明: 880, 中和: 881, 均平: 881, 万历: 1573, 洪武: 1368, 永乐: 1403 };
export function parseYearFromDateText(s) {
  const t = String(s == null ? '' : s);
  if (!t.trim()) return 0;
  const ad = t.match(/(\d{3,4})\s*年/);
  if (ad) {
    const y = Number(ad[1]);
    if (y >= 600 && y <= 2200) return y;
  }
  for (const [era, base] of Object.entries(ERA_BASE_YEAR)) {
    const m = t.match(new RegExp(era + '(元|[一二三四五六七八九十两\\d]+)年'));
    if (m) {
      const n = m[1] === '元' ? 1 : cnNumToInt(m[1]) || 1;
      return base + n - 1;
    }
  }
  return 0;
}

export function runDeterministicLint(text, opts = {}) {
  const src = String(text || '');
  const hits = [];

  // 硬校验只拦真正的硬伤（现代违禁词、重复段、格式泄露、显式笔数算错、年代穿帮）；
  // AI 套话与重复微操统一归 detectAiFlavor 评分，不再重复拦截或把普通高频词判为 fatalCount！
  const extraBan = (opts && opts.style && opts.style.banWords) || (opts && opts.banWords) || [];
  for (const w of new Set([...MODERN_WORDS, ...extraBan])) {
    const cnt = src.split(w).length - 1;
    if (cnt > 0) hits.push({ type: 'anachronism', severity: 'high', token: w, count: cnt, msg: `出现现代/出戏词「${w}」×${cnt}` });
  }
  const modernComp = src.match(MODERN_COMPANY_RE);
  if (modernComp && modernComp.length) {
    hits.push({ type: 'anachronism', severity: 'high', token: modernComp[0], count: modernComp.length, msg: `出现现代商业词「${modernComp[0]}」×${modernComp.length}（历史专名“东印度公司”除外）` });
  }
  for (const w of SOFT_MODERN_WORDS) {
    const cnt = src.split(w).length - 1;
    if (cnt > 0) hits.push({ type: 'anachronism', severity: 'low', token: w, count: cnt, msg: `轻度现代词「${w}」×${cnt}（如出现在古代对白中请替换；前世视角内可酌情保留）` });
  }

  // 检测重复或高度相似的整句（长度 >= 18 字）
  const paras = src.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const seenPara = new Map();
  let dupParas = 0;
  for (const p of paras) {
    if (p.length < 18) continue;
    const key = p.replace(/\s+/g, '');
    seenPara.set(key, (seenPara.get(key) || 0) + 1);
    if (seenPara.get(key) === 2) dupParas++;
  }
  if (dupParas > 0) {
    hits.push({ type: 'repeat', severity: 'high', token: '重复段落', count: dupParas, msg: `发现 ${dupParas} 处完全重复的段落` });
  }

  // 跨章复述（防“招兵榜/契约/告示/系统提示”整段抄上一章）：由调用方通过 opts.prevTexts 传入前文
  const prevTexts = Array.isArray(opts && opts.prevTexts) ? opts.prevTexts : [];
  let crossRepeatCount = 0;
  if (prevTexts.length) {
    const cHits = crossRepeatHits(src, prevTexts, { minLen: 18, maxHits: 3 });
    crossRepeatCount = cHits.length;
    if (cHits.length) {
      const sample = cHits.map((h) => `「${h.text.slice(0, 26)}…」（${h.length}字，与${h.prevLabel || '前文'}重复）`).join('；');
      hits.push({
        type: 'repeat',
        severity: 'high',
        token: '跨章复述',
        count: cHits.length,
        msg: `与上一章/前文整段重复 ${cHits.length} 处（≥18字照抄）：${sample}。同一段榜文/告示/契约/系统原文全书只可完整出现一次，后文只能一句概述`,
      });
    }
  }

  // 习惯性模板词（作者级口头禅）：单章同词 ≥3 次给 low、≥5 次给 med，避免“骤然/瞬间/猛地/滚烫/咧嘴”这类词刷屏
  const ticCounts = countTics(src);
  let ticTotal = 0;
  for (const [w, n] of Object.entries(ticCounts)) {
    ticTotal += n;
    if (n >= 3) {
      hits.push({
        type: 'ai_flavor',
        severity: n >= 5 ? 'med' : 'low',
        token: w,
        count: n,
        msg: `模板词「${w}」本章出现 ${n} 次（建议同词≤2 次，换精准动词或直接删修饰）`,
      });
    }
  }

  // 超长句（≥75 字中间无句号）：≥8 处给 med，4—7 处给 low——手机端阅读吃不下长句
  const longInfo = longSentences(src, 75);
  if (longInfo.count >= 4) {
    hits.push({
      type: 'style',
      severity: longInfo.count >= 8 ? 'med' : 'low',
      token: '长句',
      count: longInfo.count,
      msg: `超长句（≥75字无句号）${longInfo.count} 处（最长 ${longInfo.longest} 字）：${longInfo.samples.map((s) => `「${s}…」`).join('、')}；建议拆成 2—3 句短句`,
    });
  }

  // 相对/累计时间短语：只列清单提示，审稿与人工须按“故事日期 + 事件发生章”反推核对（不直接判错）
  const relativeTimes = findRelativeTimePhrases(src);

  // 心理描写连续过多提示（非引号内）
  let longPsychCount = 0;
  for (const p of paras) {
    if (p.length >= 90 && !/[“"「]/.test(p)) {
      const psy = (p.match(/心想|觉得|明白|意识到|暗想|忍不住|心里|脑海|念头/g) || []).length;
      if (psy >= 3) longPsychCount++;
    }
  }
  if (longPsychCount > 0) {
    hits.push({ type: 'ai_flavor', severity: 'low', token: '心理描写偏长', count: longPsychCount, msg: `${longPsychCount} 个段落心理活动词偏密，建议改成动作或对话` });
  }

  // 检测对话比例 & 连续无归属极短对白
  const dialogueLines = paras.filter((p) => /[“"「].+[”"」]/.test(p));
  const ultraShortDialogues = dialogueLines.filter((p) => {
    const inside = (p.match(/[“"「]([^”"」]+)[”"」]/g) || []).join('').replace(/[“"”「」\s，。？！…]/g, '');
    return inside.length > 0 && inside.length <= 3;
  });

  // 汇总文中提及的钱数/数量/时长供审稿 Agent 重点比对（唐末用贯/石/斤/匹，故单位表不限于两/文）
  const moneyMentions = [...new Set((src.match(/(?:\d+|[一二三四五六七八九十百千万两半]+)\s*(?:贯|缗|石|斤|匹|颗|艘|面|顷|亩|两|钱|文)(?:银子|碎银|铜钱)?/g) || []).slice(0, 24))];
  const rateMentions = [...new Set((src.match(/月息\s*[一二三四五六七八九十\d.]+\s*分/g) || []).slice(0, 6))];

  // 检测正文残余 Markdown（** / ## / 反引号）与意外英文单词漏入
  if (/\*\*|```|^#{1,6}\s/m.test(src)) {
    hits.push({ type: 'format', severity: 'high', token: 'Markdown残留', count: 1, msg: '正文混入 Markdown 符号（如 **、### 或反引号），请清为纯小说文本' });
  }
  const engLeaks = (src.match(/\b[A-Za-z]{3,}\b/g) || []).filter((w) => !['VOC', 'CEO', 'CFO', 'COO', 'KPI'].includes(w.toUpperCase()));
  if (engLeaks.length) {
    hits.push({ type: 'format', severity: 'high', token: engLeaks[0], count: engLeaks.length, msg: `正文混入英文漏词「${[...new Set(engLeaks)].slice(0, 5).join(', ')}」` });
  }

  // 校验句内“X笔…Y笔…共Z笔/个”显式笔数和是否一致（排除含扣减/核销语义的句子）
  const countSentences = src.match(/[^。！？\n]{6,140}(?:总共|共计|合计|一共)\s*[一二三四五六七八九十\d]+\s*(?:笔|个数字|项)/g) || [];
  for (const sent of countSentences) {
    if (/核销|扣除|减去|去掉|抵扣|删去|冲抵|少[算了]/.test(sent)) continue;
    const totM = sent.match(/(?:总共|共计|合计|一共)\s*([一二三四五六七八九十\d]+)\s*(?:笔|个数字|项)/);
    if (!totM) continue;
    const declared = cnNumToInt(totM[1]);
    const head = sent.slice(0, totM.index);
    const parts = [...head.matchAll(/([一二两三四五六七八九十\d]+)\s*笔/g)].map((x) => cnNumToInt(x[1])).filter((n) => Number.isFinite(n));
    if (parts.length >= 2 && Number.isFinite(declared)) {
      const sum = parts.reduce((a, b) => a + b, 0);
      if (sum !== declared) {
        hits.push({ type: 'logic', severity: 'high', token: '笔数不平', count: 1, msg: `句内笔数相加不符：${parts.join('+')} = ${sum}，但文中写成「${declared}」（${sent.slice(0, 36)}…）` });
      }
    }
  }

  // 明显年代错乱器物/人物检测（优先使用本作专属 style.anachronismWatch，绝不跨书误用晚明禁忌表）
  const eraYearM = String((opts && opts.era) || '').match(/(?:^|[^\d])([1-9]\d{2,3})(?:[^\d]|$)/);
  const yearNum = Number(opts && opts.year) || (eraYearM ? Number(eraYearM[1]) : 0);
  const headDateSample = src.slice(0, 300);
  const watch =
    opts && opts.style && Array.isArray(opts.style.anachronismWatch)
      ? opts.style.anachronismWatch
      : Array.isArray(opts && opts.anachronismWatch)
        ? opts.anachronismWatch
        : [];
  // 章节故事年份（2026-12-31 增）：按快照 time / dateText 解析出本章所处公元年，供 when 未命中开篇时的回退判定
  const chapterYear = parseYearFromDateText(opts && (opts.chapterDate || opts.dateText || opts.storyDate));
  for (const rule of watch) {
    if (!rule || !rule.token || !src.includes(rule.token)) continue;
    const whenRe = typeof rule.when === 'string' ? new RegExp(rule.when) : rule.when;
    const hasMax = Number(rule.maxYear || 0) > 0;
    // 触发规则（2026-12-31 修 + 当日补回退）：
    // ① 有 when：先看开篇 300 字时间窗，命中即触发；
    //    未命中但能从 stateSnapshot.time 解析出本章年份时，按 maxYear >= 本章年份 判定（回退，避免开头不写年号的章节漏报）；
    //    两者都拿不到时间则不触发，防止把“登基后才用的年号”按全书起始年误杀。
    // ② 无 when 但有 maxYear：按本章年份（拿不到用作品起始年）判定；③ 两者皆无 = 全书无条件禁用词。
    let triggered = false;
    if (whenRe) {
      if (whenRe.test(headDateSample)) triggered = true;
      else if (chapterYear && hasMax) triggered = Number(rule.maxYear) >= chapterYear;
    } else if (hasMax) {
      const y = chapterYear || yearNum;
      triggered = y ? Number(rule.maxYear) >= y : true;
    } else {
      triggered = true;
    }
    if (triggered) {
      hits.push({ type: 'anachronism', severity: rule.severity || 'high', token: rule.token, count: 1, msg: rule.msg });
    }
  }

  const wc = countWords(src);
  if (opts && opts.maxWords && wc > opts.maxWords) {
    hits.push({
      type: 'word_limit',
      severity: 'high',
      token: '超字数',
      count: wc - opts.maxWords,
      msg: `字数超出设定上限：当前 ${wc} 字，超过上限 ${opts.maxWords} 字（目标约 ${opts.targetWords || opts.maxWords} 字），请精炼压缩冗余铺陈并保留全部核心剧情与钩子`,
    });
  }

  const highCount = hits.filter((h) => h.severity === 'high').length;
  const medCount = hits.filter((h) => h.severity === 'med').length;

  return {
    wordCount: wc,
    paragraphCount: paras.length,
    dialogueParagraphs: dialogueLines.length,
    ultraShortDialogues: ultraShortDialogues.length,
    moneyMentions,
    rateMentions,
    ticCounts,
    ticTotal,
    longSentenceCount: longInfo.count,
    longSentenceLongest: longInfo.longest,
    crossRepeatCount,
    relativeTimes,
    hits,
    highCount,
    medCount,
    passed: highCount === 0,
  };
}

export function formatLintSummary(lint) {
  if (!lint) return '（无）';
  const lines = [];
  if (lint.hits.length) {
    lint.hits.forEach((h) => lines.push(`- [${h.severity}/${h.type}] ${h.msg}`));
  } else {
    lines.push('- 代码扫描：未命中明显 AI 套话、现代违禁词、重复段落或跨章复述。');
  }
  if (lint.rateMentions.length) lines.push(`- 文中出现的月息：${lint.rateMentions.join('、')}`);
  if (lint.moneyMentions.length) lines.push(`- 文中出现的金额/数量（审稿需逐项验算）：${lint.moneyMentions.slice(0, 16).join('、')}`);
  if (lint.relativeTimes && lint.relativeTimes.length) {
    lines.push(`- 相对/累计时间表述（须对照故事日期与事件章反推）：${lint.relativeTimes.join('、')}`);
  }
  if (lint.ticTotal) lines.push(`- 模板词合计 ${lint.ticTotal} 处：${Object.entries(lint.ticCounts || {}).map(([w, n]) => `${w}×${n}`).join('、')}`);
  if (lint.longSentenceCount) lines.push(`- 超长句（≥75字）${lint.longSentenceCount} 处（最长 ${lint.longSentenceLongest} 字）`);
  return lines.join('\n');
}

/* ================================================================
 * 2) 场间状态交接卡（分幕/分场写作时防止瞬移、重复、改数字、忘记上一句）
 * ================================================================ */
export async function buildSceneBridge(prevSceneText, sceneIdx, totalScenes) {
  const clipped = String(prevSceneText || '').trim();
  if (!clipped) return null;
  const tail = clipped.length > 2600 ? '……' + clipped.slice(-2600) : clipped;
  try {
    const out = await chat({
      model: aiModels().review,
      messages: [
        {
          role: 'system',
          content: '你是连续性场记，只从给定正文里提取客观状态，严禁推断或编造。只输出 JSON。',
        },
        {
          role: 'user',
          content:
            `这是第 ${sceneIdx + 1}/${totalScenes} 部分刚写完的正文：\n<<<本段正文>>>\n${tail}\n<<<结束>>>\n\n` +
            '请输出交接 JSON 给下一部分起笔用：\n' +
            '{"location":"结束时主要人物具体位置(15字内)","time":"结束时辰/天气(15字内)","physicalState":"门开没开、谁站哪、手里拿什么、伤势/体力状态(40字内)","moneyAndItems":"本段确认或变化过的钱数/利率/契据/物件(50字内)","knownFacts":"本段新揭晓或各人刚得知的信息(50字内)","lastActionAndLine":"最后一个动作或最后一句关键对白(40字内)","forbiddenRepeats":["本段已经写过、下一部分禁止重复发生的动作/台词/信息(2-4条)"]}',
        },
      ],
      temperature: 0.1,
      maxTokens: 600,
      json: true,
      disableThinking: true,
      timeoutMs: 45000,
    });
    const obj = parseJsonSafe(out.content);
    return { bridge: obj, usage: out.usage };
  } catch (e) {
    return { bridge: null, usage: null };
  }
}

export function formatSceneBridge(bridge) {
  if (!bridge || typeof bridge !== 'object') return '';
  const lines = ['【上一段结束交接卡（下一段必须无缝接住，严禁瞬移或重复）】'];
  if (bridge.location) lines.push(`- 位置：${bridge.location}`);
  if (bridge.time) lines.push(`- 时辰/环境：${bridge.time}`);
  if (bridge.physicalState) lines.push(`- 现场物理状态：${bridge.physicalState}`);
  if (bridge.moneyAndItems) lines.push(`- 已确认钱数与物件：${bridge.moneyAndItems}`);
  if (bridge.knownFacts) lines.push(`- 人物刚得知的信息：${bridge.knownFacts}`);
  if (bridge.lastActionAndLine) lines.push(`- 上一段最后定格：${bridge.lastActionAndLine}`);
  if (Array.isArray(bridge.forbiddenRepeats) && bridge.forbiddenRepeats.length) {
    lines.push(`- 禁止重复：${bridge.forbiddenRepeats.join('；')}`);
  }
  return lines.join('\n');
}

/* ================================================================
 * 3) 独立低温度审稿门禁（既抓逻辑硬伤，也抓结构性AI味与枯燥无趣）
 * ================================================================ */
export async function reviewChapterDraft({ project, ch, writeContext, plan, draft, lintReport, aiFlavorReport, engagementReport }) {
  const style = await getProjectStyle(project && project._id, project);
  const lint = lintReport || runDeterministicLint(draft, { era: project && project.era, style });
  const af = aiFlavorReport || detectAiFlavor(draft, null);
  const eng = engagementReport || detectEngagement(draft);
  const clippedDraft = clipHeadTail(draft, 12000, 0.3);
  const models = aiModels();
  const system = buildReviewSystem(project || {}, style);

  const user =
    `【参考基准（章节写作包，一切以此为准）】\n${String(writeContext || '').slice(0, 16000)}\n` +
    (plan ? `\n【本章原定戏剧脚本】\n${String(plan).slice(0, 1500)}\n` : '') +
    `\n【代码预扫描结果】\n${formatLintSummary(lint)}\n${formatAiFlavor(af)}\n${formatEngagement(eng)}\n` +
    `\n【待审稿正文（${ch ? ch.title : '本章'}，约 ${lint.wordCount} 字）】\n<<<正文开始>>>\n${clippedDraft}\n<<<正文结束>>>\n\n` +
    '【三项打分口径】\n' +
    '- score（逻辑与成稿品质 0-100）：有明显前后矛盾、算错数字、瞬移、权限串台或答非所问，标 high 且 score ≤ 74。\n' +
    '- aiScore（活人感 0-100）：≥88 像真人手写（无碎片回车体、无旁白自问自答、无捧哏乒乓球问答、无PPT汇报、无文艺金句收尾、无章末无谓叹气/心理独白）；74-87 有AI感；<74 明显AI腔。\n' +
    '- engagementScore（阅读趣味与翻页欲 0-100）：≥85 好看抓人（开篇3句入戏、人物各有私心有拉扯、对白带刺带乐子、烟火足、章末活钩子让人想点下一章）；70-84 偏平；<70 枯燥像流水账。\n\n' +
    '请严格审校后输出 JSON：\n' +
    '{"score":0到100的整数,' +
    '"aiScore":0到100的整数,' +
    '"engagementScore":0到100的整数,' +
    '"summary":"一句话直说最大亮点与最大硬伤/枯燥点（45字内）",' +
    '"issues":[{"severity":"high|med|low","type":"logic|arithmetic|dialogue|continuity|ai_flavor|boring|hook|ending_sigh|ledger_talk|asset_ledger|address|anachronism|repeat|copy_repeat|new_entity|system_breach|style","quote":"正文里出问题的原句（尽量原样摘录15-50字）","problem":"具体哪里矛盾/称呼违规/AI腔/无聊（30字内）","fix":"具体怎么改成活人好戏（45字内）"}]}\n' +
    '最多列 8 条最关键的问题，真没问题不要硬凑。只输出 JSON。';

  const out = await chat({
    model: models.review,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: 0.15,
    maxTokens: 1800,
    json: true,
    disableThinking: true,
    timeoutMs: 90000,
  });

  const obj = parseJsonSafe(out.content) || {};
  const issues = Array.isArray(obj.issues) ? obj.issues.filter((x) => x && (x.problem || x.quote)).slice(0, 10) : [];
  const highIssues = issues.filter((x) => x.severity === 'high').length;
  const rawScore = Number.isFinite(Number(obj.score)) ? Math.max(0, Math.min(100, Math.round(Number(obj.score)))) : (highIssues ? 65 : 82);
  const aiScore = Number.isFinite(Number(obj.aiScore)) ? Math.max(0, Math.min(100, Math.round(Number(obj.aiScore)))) : null;
  const engagementScore = Number.isFinite(Number(obj.engagementScore)) ? Math.max(0, Math.min(100, Math.round(Number(obj.engagementScore)))) : null;
  const fatalCount = highIssues + lint.highCount;
  const passed = fatalCount === 0 && rawScore >= 76 && (aiScore == null || aiScore >= 78) && (engagementScore == null || engagementScore >= 74);

  return {
    score: rawScore,
    aiScore,
    engagementScore,
    passed,
    fatalCount,
    summary: String(obj.summary || (passed ? '逻辑稳、活人感与可读性达标' : '存在需要修复的硬伤、AI腔或平淡处')).trim(),
    issues,
    lint,
    usage: out.usage,
    model: out.model,
  };
}

/* ================================================================
 * 4) 定向外科修稿（修硬伤 + 救活平淡/AI腔段落，绝不把鲜活文笔修死）
 * ================================================================ */
export async function repairDraft({ project, draft, review, writeContext, targetWords = 0, maxWords = 0 }) {
  const style = await getProjectStyle(project && project._id, project);
  const highAndMed = (review.issues || []).filter((x) => x.severity === 'high' || x.severity === 'med');
  const lintHits = ((review.lint && review.lint.hits) || []).filter((h) => h.severity === 'high' || h.severity === 'med');
  if (!highAndMed.length && !lintHits.length) return { content: draft, repaired: false, usage: null };

  const issueLines = [];
  highAndMed.forEach((it, i) => {
    issueLines.push(`${i + 1}. [${it.severity}/${it.type}] 原句：「${it.quote || '（定位相关段落）'}」 → 问题：${it.problem} → 改法：${it.fix}`);
  });
  lintHits.forEach((h) => {
    issueLines.push(`- [代码扫描/${h.type}] ${h.msg}`);
  });

  const hasStyleOrBoring = highAndMed.some((x) =>
    ['ai_flavor', 'boring', 'hook', 'dialogue', 'ending_sigh', 'ledger_talk', 'asset_ledger'].includes(x.type)
  );
  const src = String(draft || '').trim();
  const srcWc = countWords(src);
  const needTrim = !!(maxWords && srcWc > maxWords);
  const trimLo = Math.max(style.chapterWords || 1500, (targetWords || maxWords) - 180);
  const rule5 = needTrim
    ? `5. **硬控字数脱水**：原稿当前 ${srcWc} 字，严重超出上限 ${maxWords} 字。请在完整保留全部核心事件、硬数字、人物私心对白与章末钩子的前提下，删去水词、重复解释与拖沓铺陈，把全章精炼压缩至 ${trimLo}—${maxWords} 汉字。直接输出完整正文。`
    : '5. 严禁通过删段落或大幅缩水字数偷懒（改后字数不少于原文 88%）。直接输出完整正文。';
  const out = await chat({
    model: aiModels().write,
    messages: [
      {
        role: 'system',
        content:
          `你是长篇历史小说《${project.title}》的金牌修稿主编。任务：做**精准外科手术式修稿**——只改下方清单指出的逻辑矛盾、数字错误、结构性 AI 腔、超字数注水和平淡无趣处。` +
          '保留原文中写得鲜活好笑、有烟火气的段落与情节顺序，**严禁把有意思的土味比喻和市井损话修成干巴巴的白开水！** 直接输出修改后的完整纯文本正文，段间空行，不要任何解释、标题或标记。',
      },
      {
        role: 'user',
        content:
          `【硬事实基准（节选）】\n${String(writeContext || '').slice(0, 16000)}\n\n` +
          `【必须逐条修复的问题清单】\n${issueLines.join('\n')}\n\n` +
          `【原文（约 ${srcWc} 字）】\n<<<原文开始>>>\n${clipHeadTail(src, 12000, 0.3)}\n<<<原文结束>>>\n\n` +
          '改稿铁律：\n' +
          '1. 修逻辑/数字/连续性时严格对齐基准；如涉及算账或耗料戏须核平细目。\n' +
          '2. 修 AI 腔（ai_flavor / ending_sigh / ledger_talk / asset_ledger）时：合并装酷碎片短段为扎实自然段，删掉旁白自问自答、PPT排比、章末文艺金句或多余叹气/心理独白，去掉非本书适用场景里强塞的家底清单与口号。\n' +
          '3. 修枯燥/对白（boring/dialogue/hook）时：给配角加上真实私心与小动作，补足现场烟火物件或冷幽默反差，让对话直接接茬带刺。\n' +
          buildRepairExtra(style) +
          rule5,
      },
    ],
    temperature: hasStyleOrBoring ? 0.55 : 0.35,
    frequencyPenalty: hasStyleOrBoring ? 0.12 : 0,
    maxTokens: needTrim
      ? Math.min(6000, Math.max(1600, Math.round(maxWords * 1.15) + 200))
      : Math.min(8192, Math.max(2400, Math.round(srcWc * 1.4) + 300)),
    timeoutMs: 180000,
  });

  const fixed = String(out.content || '').trim();
  const minAllowed = needTrim ? Math.max(800, Math.round(trimLo * 0.78)) : srcWc * 0.86;
  if (!fixed || countWords(fixed) < minAllowed) {
    return { content: src, repaired: false, usage: out.usage, skippedReason: '修稿结果长度异常（可能丢了章末内容），已保留原稿' };
  }
  return {
    content: fixed,
    repaired: true,
    usage: out.usage,
    model: out.model,
    lintAfter: runDeterministicLint(fixed, { era: project.era, style, targetWords, maxWords }),
  };
}

/* ================================================================
 * 5) 结构化状态快照提取（JSON Fact Sheet，供下一章硬约束承接）
 * ================================================================ */
export async function extractStateSnapshot({ project, ch, prevSnapshot, text, anchorText = '' }) {
  const src = String(text || '').trim();
  if (!src) return { snapshot: null, usage: null };
  // 长章必须带章末：只喂开头会把章末的位置/人物/局面变化全漏掉 → 下一章直接接错
  const clipped = clipHeadTail(src, 12000, 0.28);

  const out = await chat({
    model: aiModels().review,
    messages: [
      {
        role: 'system',
        content:
          `你是小说《${project.title}》的连续性事实管理员。` +
          '从本章正文中提取“本章结束时的客观事实快照”，只写正文里明确发生或确认的事，严禁编造或推测未来。只输出 JSON。',
      },
      {
        role: 'user',
        content:
          `章节：${ch.title}\n` +
          (prevSnapshot ? `\n【上一章结束时的旧快照（在此基础上继承并更新变化项）】\n${JSON.stringify(prevSnapshot)}\n` : '') +
          (anchorText ? `\n【时间锚点（time 必须顺此往后推，带上年号/公元年份，不得写回开篇年份）】${anchorText}\n` : '') +
          `\n【本章正文】\n<<<正文开始>>>\n${clipped}\n<<<正文结束>>>\n\n` +
          '请输出本章结束时的最新 JSON 事实快照（严格精炼：总长控制在 1400 字内，characters 最多 6 人，其余数组各最多 6 条、每条不超过 30 字，否则会被截断）：\n' +
          '{"time":"本章结束时的具体时间/时辰（按时间锚点写明本书朝代年号或公元年份+月份/时辰）","location":"主角结束时具体所在地点","cashOnHand":"主角当前明确手头钱粮/银钱（严格按本书货币口径，没写清就标 未知）","debts":["仍未还清的债务及期限（已还清勿保留）"],"keyItems":["重要物件及当前在谁手里"],"assetsOrProgress":["据点/船队/军马/工坊/兵力/工艺试错进展（无变化可留空数组）"],"resources":["【新增·资源账】可消耗资源当前余额（如雪盐/硝石/硫磺/火药/轰天雷/箭矢/粮草/现钱/官绢/战马，逐项写数量+单位；本章有进出必须写清 期初±进出=期末；未交代写 未知）"],"ledgerFigures":["【新增·固定口径与累计数】本书关键固定数值与累计口径（如月饷标准、已连续发饷月数、各军欠饷月数、干股比例/分红、旧债已还/待还批次、某批货总数；无变化可留空）"],"characters":[{"name":"姓名","status":"在场|离场|死亡","location":"位置","injuries":"伤病或无（已痊愈填 无）","knows":"本章确认他知道的关键信息(20字内)","wants":"他此刻最急着要的事(20字内)"}],"openCommitments":["本章立下/未兑现的约定、期限或威胁"],"summaryDelta":"用1句话说清本章结束后局面比上一章变了什么"}',
      },
    ],
    temperature: 0.15,
    maxTokens: 4500,
    json: true,
    disableThinking: true,
    timeoutMs: 90000,
  });

  const obj = parseJsonSafe(out.content);
  return { snapshot: obj && typeof obj === 'object' ? obj : null, usage: out.usage, model: out.model };
}

/* ================================================================
 * 6) 跨章事实与时序互审（吸收 storyloom-ai + Graphiti 时序账本）
 *    专查：物品凭空出现/易主冲突、人物认知穿帮、跨章银钱/日期/伤势漂移、伏笔漏接或抢揭
 * ================================================================ */
export async function crossAuditChapter({ project, ch, draft, writeContext, memoryMeta }) {
  const src = String(draft || '').trim();
  if (!src) return null;
  const models = aiModels();
  const out = await chat({
    model: models.review,
    messages: [
      {
        role: 'system',
        content:
          `你是长篇历史小说《${project.title}》的跨章连续性终审法官（专抓“写到后文忘前文”的长记忆穿帮）。` +
          '严禁吹捧、严禁编造；只对照下方「分层长记忆、时序实体账本、跨章 BM25 原文召回、伏笔台、人物库」逐条核查本章正文。只输出 JSON。',
      },
      {
        role: 'user',
        content:
          `【跨章事实与长记忆基准】\n${String(writeContext || '').slice(0, 16000)}\n\n` +
          `【待互审章节：${ch ? ch.title : '本章'}（约 ${countWords(src)} 字）】\n<<<正文开始>>>\n${clipHeadTail(src, 13000, 0.3)}\n<<<正文结束>>>\n\n` +
          '请重点核查 9 类长记忆穿帮并输出 JSON：\n' +
          '1. item_teleport：物品/契据/账本/银两归属与前文矛盾或凭空出现；\n' +
          '2. knowledge_leak：人物说出了按时间线他还不应该知道的秘密/信息，或忘了他前文刚得知的事；\n' +
          '3. money_math_drift：银钱数额、债务利率、日期倒计时、航程与前文召回原段或账本冲突；\n' +
          '4. persona_drift：隔章再出场的角色伤病、位置、身份、称谓或性格与前文割裂；\n' +
          '5. foreshadow_conflict：未到回收点的伏笔被提前说破，或本该衔接的前文线索被忘掉；\n' +
          '6. new_entity_drift：正文出现人物库/设定/前文都没有的具名人物、地名、船号、商号、官职或组织（细纲点名或一次性路人可标 low；被写进主线的标 high）。\n' +
          '7. arithmetic_ledger（2026-12-31 新增）：产量×出率、单价×数量、人数×月饷、累计月数、分成比例、库存耗用算不平，或资源余额与前文矛盾、新增库存/军火未交代来源与时间；\n' +
          '8. copy_repeat（新增）：与前文整段照抄（连续≥18字的榜文/告示/契约/账单/系统面板/台词），同一段原文全书只可完整出现一次；\n' +
          '9. system_rule_breach（新增）：出现本书未设定过的系统模块（商城/积分/抽奖等）或系统警告与已定规则矛盾。\n\n' +
          '返回 JSON：\n' +
          '{"score":0到100的整数,"passed":true或false,"summary":"一句话给出跨章一致性结论(45字内)",' +
          '"conflicts":[{"severity":"high|med|low","category":"item_teleport|knowledge_leak|money_math_drift|persona_drift|foreshadow_conflict|new_entity_drift|arithmetic_ledger|copy_repeat|system_rule_breach","currentQuote":"本章出错原句(15-45字)","priorRef":"前文出处或账本事实(如 第19章/时序账本:xxx)","problem":"具体哪里前后矛盾(35字内)","fix":"精准改法(45字内)"}],' +
          '"verifiedFacts":["核对无误的关键跨章衔接点(2-4条短句)；涉及算账的请直接写出验证算式(如 240000×0.7=168000=68000+100000)"]}\n' +
          '确实没穿帮时 conflicts 返回空数组 []，绝不硬凑。只输出 JSON。',
      },
    ],
    temperature: 0.12,
    maxTokens: 1800,
    json: true,
    disableThinking: true,
    timeoutMs: 90000,
  });

  const obj = parseJsonSafe(out.content) || {};
  const conflicts = Array.isArray(obj.conflicts) ? obj.conflicts.filter((x) => x && x.problem).slice(0, 12) : [];
  const highCnt = conflicts.filter((x) => x.severity === 'high').length;
  const score = Number.isFinite(Number(obj.score)) ? Math.max(0, Math.min(100, Math.round(Number(obj.score)))) : (highCnt ? 65 : 92);
  const passed = highCnt === 0 && score >= 80;
  return {
    score,
    passed,
    summary: String(obj.summary || (passed ? '跨章事实、物品归属与人物认知未见明显冲突' : '发现跨章长记忆冲突')).trim(),
    conflicts,
    verifiedFacts: Array.isArray(obj.verifiedFacts) ? obj.verifiedFacts.slice(0, 6) : [],
    memoryMeta: memoryMeta || null,
    usage: out.usage,
    model: out.model,
  };
}
