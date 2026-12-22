// 代码级硬校验 + 独立低温度审稿门禁 + 定向修稿 + 场间状态交接 + 结构化状态快照
import { chat, aiModels } from './ai.js';
import { countWords } from '../utils.js';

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

/* ================================================================
 * 1) 代码级确定性扫描（零 token，< 2ms）
 *    不指望 Prompt 自律：高频 AI 套话、现代违禁词、重复小动作、重复段落、疑似心理描写过长
 * ================================================================ */
const AI_CLICHES = [
  '深吸一口气', '倒吸一口凉气', '倒抽一口冷气', '倒抽了一口凉气', '眼神一凛', '目光一凝', '嘴角勾起', '嘴角微微上扬', '一抹冷笑',
  '空气仿佛凝固', '气氛骤然凝固', '难以言喻', '一切才刚刚开始', '这一刻，他终于',
  '命运的齿轮', '宛如', '不由自主', '心中一紧', '心头一震', '眸色一沉',
  '瞳孔微缩', '骨节泛白', '某种意义上', '不仅是', '更是一场',
];

const MODERN_WORDS = [
  '公司', '集团', '股权', '股份制', 'CEO', 'CFO', 'COO', 'KPI', '现金流',
  '资金链', '报表', '财报', '审计报告', '预算', '降维打击', '赢麻了', '破产清算',
  '杠杆收购', '殖民地', '系统性风险', '底层逻辑', '赋能', '抓手', '闭环',
  '情绪价值',
];
const SOFT_MODERN_WORDS = ['信息差', '心理预期', '概率', '效率'];

// 疑似“省略题目直接给答案 / 超人速记”模式（防止 Ch17 类空算账硬伤）
const EMPTY_MATH_TRICK_PATTERNS = [
  /(?:报出|报了|随手报|念出)[^。！？\n]{0,30}(?:模拟乱账|一串[^。！？\n]{0,8}数字|语速快得像倒豆子|快得像倒豆子)/g,
  /(?:语速快得像倒豆子|十来个数字|几十个数字|一串数字)[^。！？\n]{0,25}(?:默写|平账|算清|全算出来)/g,
];

// 明确年代禁忌词（天启初年 1622 前后；按项目 era / 文中年份触发）
const ANACHRONISM_WATCH = [
  { token: '宽永通宝', when: /天启|162[0-5]/, severity: 'high', msg: '「宽永通宝」系 1626/1636 年后方铸，天启初年不可出现' },
  { token: '郑成功', when: /天启[一二三]|162[0-3]/, severity: 'high', msg: '郑成功 1624 年生，天启一至三年不可出场或提及大名' },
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

const REPEAT_PROPS = [
  { label: '数钱/铜钱', re: /数(?:了数|着)?(?:铜钱|钱)/g, max: 2 },
  { label: '拍灰', re: /拍(?:了拍)?灰/g, max: 2 },
  { label: '沉默/顿了顿', re: /沉默(?:了)?半晌|顿了顿|停顿了一下/g, max: 3 },
  { label: '叹气', re: /叹(?:了)?一口气|长叹/g, max: 2 },
  { label: '冷笑', re: /冷笑(?:一声)?/g, max: 2 },
];

export function runDeterministicLint(text) {
  const src = String(text || '');
  const hits = [];

  for (const phrase of AI_CLICHES) {
    const cnt = src.split(phrase).length - 1;
    if (cnt > 0) hits.push({ type: 'ai_flavor', severity: cnt >= 2 ? 'high' : 'med', token: phrase, count: cnt, msg: `出现 AI 套话「${phrase}」×${cnt}` });
  }
  for (const w of MODERN_WORDS) {
    const cnt = src.split(w).length - 1;
    if (cnt > 0) hits.push({ type: 'anachronism', severity: 'high', token: w, count: cnt, msg: `出现现代/出戏词「${w}」×${cnt}` });
  }
  for (const w of SOFT_MODERN_WORDS) {
    const cnt = src.split(w).length - 1;
    if (cnt > 0) hits.push({ type: 'anachronism', severity: 'low', token: w, count: cnt, msg: `轻度现代词「${w}」×${cnt}（如出现在古代对白中请替换；现代前世视角内可酌情保留）` });
  }
  for (const prop of REPEAT_PROPS) {
    const m = src.match(prop.re);
    const cnt = m ? m.length : 0;
    if (cnt > prop.max) {
      hits.push({ type: 'repeat', severity: 'med', token: prop.label, count: cnt, msg: `重复动作「${prop.label}」出现 ${cnt} 次（建议 ≤${prop.max}）` });
    }
  }

  // 检测重复或高度相似的整句（长度 >= 12 字）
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

  // 检测对话比例 & 连续无归属极短对白（可能造成牛头不对马嘴）
  const dialogueLines = paras.filter((p) => /[“"「].+[”"」]/.test(p));
  const ultraShortDialogues = dialogueLines.filter((p) => {
    const inside = (p.match(/[“"「]([^”"」]+)[”"」]/g) || []).join('').replace(/[“"”「」\s，。？！…]/g, '');
    return inside.length > 0 && inside.length <= 3;
  });

  // 汇总文中提及的钱数与利率供审稿 Agent 重点比对
  const moneyMentions = [...new Set((src.match(/(?:\d+|[一二三四五六七八九十百千万两半]+)\s*(?:两|钱|文)(?:银子|碎银|铜钱)?/g) || []).slice(0, 20))];
  const rateMentions = [...new Set((src.match(/月息\s*[一二三四五六七八九十\d.]+\s*分/g) || []).slice(0, 6))];

  // 检测正文残余 Markdown（** / ## / 反引号）与意外英文单词漏入
  if (/\*\*|```|^#{1,6}\s/m.test(src)) {
    hits.push({ type: 'format', severity: 'high', token: 'Markdown残留', count: 1, msg: '正文混入 Markdown 符号（如 **、### 或反引号），请清为纯小说文本' });
  }
  const engLeaks = (src.match(/\b[A-Za-z]{3,}\b/g) || []).filter((w) => !['VOC', 'CEO', 'CFO', 'COO', 'KPI'].includes(w.toUpperCase()));
  if (engLeaks.length) {
    hits.push({ type: 'format', severity: 'high', token: engLeaks[0], count: engLeaks.length, msg: `正文混入英文漏词「${[...new Set(engLeaks)].slice(0, 5).join(', ')}」` });
  }

  // 检测“空算账/倒豆子报数字不给题目”强框
  for (const re of EMPTY_MATH_TRICK_PATTERNS) {
    const m = src.match(re);
    if (m && m.length) {
      hits.push({ type: 'logic', severity: 'high', token: '空算账跳题', count: m.length, msg: `疑似省略算账题目直接蹦答案（「${m[0].slice(0, 28)}」），必须逐笔列出真实数字供读者心算` });
    }
  }

  // 校验句内“X笔…Y笔…共Z笔/个”显式笔数和是否一致
  const countSentences = src.match(/[^。！？\n]{6,140}(?:总共|共计|合计|一共)\s*[一二三四五六七八九十\d]+\s*(?:笔|个数字|项)/g) || [];
  for (const sent of countSentences) {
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

  // 明显年代错乱器物/人物检测（如 1622 宽永通宝 / 郑成功）
  for (const rule of ANACHRONISM_WATCH) {
    if (src.includes(rule.token) && rule.when.test(src)) {
      hits.push({ type: 'anachronism', severity: rule.severity, token: rule.token, count: 1, msg: rule.msg });
    }
  }

  const highCount = hits.filter((h) => h.severity === 'high').length;
  const medCount = hits.filter((h) => h.severity === 'med').length;

  return {
    wordCount: countWords(src),
    paragraphCount: paras.length,
    dialogueParagraphs: dialogueLines.length,
    ultraShortDialogues: ultraShortDialogues.length,
    moneyMentions,
    rateMentions,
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
    lines.push('- 代码扫描：未命中明显 AI 套话、现代违禁词或重复段落。');
  }
  if (lint.rateMentions.length) lines.push(`- 文中出现的月息：${lint.rateMentions.join('、')}`);
  if (lint.moneyMentions.length) lines.push(`- 文中出现的金额：${lint.moneyMentions.join('、')}`);
  return lines.join('\n');
}

/* ================================================================
 * 2) 场间状态交接卡（分场写作时防止瞬移、重复、改数字、忘记上一句）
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
            `这是第 ${sceneIdx + 1}/${totalScenes} 场刚写完的正文：\n<<<本场正文>>>\n${tail}\n<<<结束>>>\n\n` +
            '请输出交接 JSON 给下一场起笔用：\n' +
            '{"location":"本场结束时主要人物具体位置(15字内)","time":"本场结束时辰/天气(15字内)","physicalState":"门开没开、谁站哪、手里拿什么、伤势/体力状态(40字内)","moneyAndItems":"本场确认或变化过的钱数/利率/契据/物件(50字内)","knownFacts":"本场新揭晓或各人刚得知的信息(50字内)","lastActionAndLine":"最后一个动作或最后一句关键对白(40字内)","forbiddenRepeats":["本场已经写过、下一场禁止重复发生的动作/台词/信息(2-4条)"]}',
        },
      ],
      temperature: 0.1,
      maxTokens: 600,
      json: true,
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
  const lines = ['【上一场结束交接卡（下一场必须无缝接住，严禁瞬移或重复）】'];
  if (bridge.location) lines.push(`- 位置：${bridge.location}`);
  if (bridge.time) lines.push(`- 时辰/环境：${bridge.time}`);
  if (bridge.physicalState) lines.push(`- 现场物理状态：${bridge.physicalState}`);
  if (bridge.moneyAndItems) lines.push(`- 已确认钱数与物件：${bridge.moneyAndItems}`);
  if (bridge.knownFacts) lines.push(`- 人物刚得知的信息：${bridge.knownFacts}`);
  if (bridge.lastActionAndLine) lines.push(`- 上一场最后定格：${bridge.lastActionAndLine}`);
  if (Array.isArray(bridge.forbiddenRepeats) && bridge.forbiddenRepeats.length) {
    lines.push(`- 禁止重复：${bridge.forbiddenRepeats.join('；')}`);
  }
  return lines.join('\n');
}

/* ================================================================
 * 3) 独立低温度审稿门禁（抓逻辑矛盾、牛头不对马嘴对白、人设穿帮）
 * ================================================================ */
export async function reviewChapterDraft({ project, ch, writeContext, plan, draft, lintReport }) {
  const lint = lintReport || runDeterministicLint(draft);
  const clippedDraft = String(draft || '').slice(0, 12000);
  const models = aiModels();

  const system =
    `你是长篇历史小说《${project.title}》的冷面金牌审校编辑（只抓真硬伤，不吹捧、不乱删好笑鲜活的句子）。` +
    '你的职责是逐条严查：' +
    '1）前后矛盾与逻辑硬伤；' +
    '2）**权限与利益链串台（high）**：检查谁管哪口锅——商人（如周洪德）能否查官府内部账？把柄/靠山（如吴师爷）有没有用反？' +
    '3）**跳题空算与笔数算错（high）**：凡考校/模拟账/对账戏，是否只说“报了一串数字/十几笔账”却不写出具体题目直接给答案？逐笔加减、`X笔+Y笔=Z笔` 及银钱/利率是否真算平？' +
    '4）**能力超标与人设失真（med/high）**：刚学本事的小角色有没有被写成超人速记机、一听就会？严防把崔源写懦弱；' +
    '5）**跨章事实张冠李戴（high）**：钱从哪挣的、谁欠谁多少、日期/航程/物件归属是否严格对照写作包（如严禁把码头代写家书14文错写成书局抄书）；' +
    '6）牛头不对马嘴、答非所问、打哑谜或木头人式僵硬对话；' +
    '7）重复段落、AI 套话、英文/Markdown 残留与时代错乱词/物（如天启二年写宽永通宝、郑成功或对白出现现代商业词）；' +
    '8）若整段过于干瘪像流水账、缺乏爽点或生活烟火气，可标 med 提示补一句冷幽默反差或大白话比喻。' +
    '只输出 JSON，不要解释。';

  const user =
    `【参考基准（章节写作包，一切以此为准）】\n${String(writeContext || '').slice(0, 7500)}\n` +
    (plan ? `\n【本章原定写作思路】\n${String(plan).slice(0, 1500)}\n` : '') +
    `\n【代码预扫描结果】\n${formatLintSummary(lint)}\n` +
    `\n【待审稿正文（${ch ? ch.title : '本章'}，约 ${lint.wordCount} 字）】\n<<<正文开始>>>\n${clippedDraft}\n<<<正文结束>>>\n\n` +
    '请严格审校后输出 JSON：\n' +
    '{"score":0到100的整数,' +
    '"summary":"一句话总评（40字内，直说最大问题是什么）",' +
    '"issues":[{"severity":"high|med|low","type":"logic|dialogue|continuity|ai_flavor|anachronism|repeat","quote":"正文里出问题的原句（尽量原样摘录15-50字）","problem":"具体哪里矛盾/接不上茬/不合理（30字内）","fix":"具体怎么改（40字内）"}]}\n' +
    '评分标准：只要有明显前后矛盾、算错数字、瞬移、或牛头不对马嘴的对白，severity 标为 high，score 不得超过 74；小问题标 med/low；确实没有问题的项不要硬凑（最多列 8 条最关键的）。只输出 JSON。';

  const out = await chat({
    model: models.review,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: 0.15,
    maxTokens: 1600,
    json: true,
    timeoutMs: 90000,
  });

  const obj = parseJsonSafe(out.content) || {};
  const issues = Array.isArray(obj.issues) ? obj.issues.filter((x) => x && (x.problem || x.quote)).slice(0, 10) : [];
  const highIssues = issues.filter((x) => x.severity === 'high').length;
  const rawScore = Number.isFinite(Number(obj.score)) ? Math.max(0, Math.min(100, Math.round(Number(obj.score)))) : (highIssues ? 65 : 82);
  const fatalCount = highIssues + lint.highCount;
  const passed = fatalCount === 0 && rawScore >= 76;

  return {
    score: rawScore,
    passed,
    fatalCount,
    summary: String(obj.summary || (passed ? '未发现严重逻辑或对话硬伤' : '存在需要修复的逻辑/对话问题')).trim(),
    issues,
    lint,
    usage: out.usage,
    model: out.model,
  };
}

/* ================================================================
 * 4) 定向外科修稿（仅修被门禁标出的硬伤，不乱改好段落）
 * ================================================================ */
export async function repairDraft({ project, draft, review, writeContext }) {
  const highAndMed = (review.issues || []).filter((x) => x.severity === 'high' || x.severity === 'med');
  const lintHits = (review.lint && review.lint.hits || []).filter((h) => h.severity === 'high' || h.severity === 'med');
  if (!highAndMed.length && !lintHits.length) return { content: draft, repaired: false, usage: null };

  const issueLines = [];
  highAndMed.forEach((it, i) => {
    issueLines.push(`${i + 1}. [${it.severity}/${it.type}] 原句：「${it.quote || '（定位相关段落）'}」 → 问题：${it.problem} → 改法：${it.fix}`);
  });
  lintHits.forEach((h) => {
    issueLines.push(`- [代码扫描/${h.type}] ${h.msg}`);
  });

  const src = String(draft || '').trim();
  const out = await chat({
    model: aiModels().chat,
    messages: [
      {
        role: 'system',
        content:
          `你是长篇历史小说《${project.title}》的定稿修稿师。任务：做**外科手术式修改**——只修复下方审稿清单指出的逻辑矛盾、牛头不对马嘴的对话、重复段落、算错数字、AI 套话和现代违禁词。` +
          '保留原文中没问题的段落、幽默反差、烟火细节、情节顺序和字数量级，**严禁把鲜活好笑的段落修成干巴巴的白开水！** 直接输出修改后的完整纯文本正文，段间空行，不要任何解释、标题或标记。',
      },
      {
        role: 'user',
        content:
          `【硬事实基准（节选）】\n${String(writeContext || '').slice(0, 5000)}\n\n` +
          `【必须逐条修复的问题清单】\n${issueLines.join('\n')}\n\n` +
          `【原文（约 ${countWords(src)} 字）】\n<<<原文开始>>>\n${src.slice(0, 12000)}\n<<<原文结束>>>\n\n` +
          '要求：修对话时务必让上一句问/压什么、下一句就直接接/躲/顶什么，像真人说话；修逻辑/数字时严格对齐基准；**若问题涉及“跳题空算/笔数不平”，必须补出 4—7 笔真实可验算的具体数字并核平加减；若涉及“权限串台”，必须把商人与官府两条线彻底拆开写清**；修完直接输出完整正文。',
      },
    ],
    temperature: 0.35,
    maxTokens: Math.min(8192, Math.max(2400, Math.round(countWords(src) * 2.1) + 400)),
    timeoutMs: 180000,
  });

  const fixed = String(out.content || '').trim();
  // 安全兜底：防止模型偷懒输出半截（少于原文 65% 则放弃自动替换）
  if (!fixed || countWords(fixed) < countWords(src) * 0.65) {
    return { content: src, repaired: false, usage: out.usage, skippedReason: '修稿结果长度异常，已保留原稿' };
  }
  return { content: fixed, repaired: true, usage: out.usage, model: out.model, lintAfter: runDeterministicLint(fixed) };
}

/* ================================================================
 * 5) 结构化状态快照提取（JSON Fact Sheet，供下一章硬约束承接）
 * ================================================================ */
export async function extractStateSnapshot({ project, ch, prevSnapshot, text }) {
  const src = String(text || '').trim();
  if (!src) return { snapshot: null, usage: null };
  const clipped = src.length > 10000 ? src.slice(0, 10000) : src;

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
          `\n【本章正文】\n<<<正文开始>>>\n${clipped}\n<<<正文结束>>>\n\n` +
          '请输出本章结束时的最新 JSON 事实快照（精炼准确，最多列 8 位本章相关核心人物，每项短句）：\n' +
          '{"time":"本章结束时的具体时间/时辰（如 天启二年夏 日中）","location":"主角结束时具体所在地点","cashOnHand":"主角当前明确手头银钱（没写清就标 未知）","debts":["仍未还清的债务及期限（含利率如原文有写）"],"keyItems":["重要物件及当前在谁手里（如 当票-崔源怀里）"],"characters":[{"name":"姓名","status":"在场|离场|死亡","location":"位置","injuries":"伤病或无","knows":"本章确认他知道的关键信息(20字内)","wants":"他此刻最急着要的事(20字内)"}],"openCommitments":["本章立下/未兑现的约定、期限或威胁"],"summaryDelta":"用1句话说清本章结束后局面比上一章变了什么"}',
      },
    ],
    temperature: 0.15,
    maxTokens: 3200,
    json: true,
    timeoutMs: 90000,
  });

  const obj = parseJsonSafe(out.content);
  return { snapshot: obj && typeof obj === 'object' ? obj : null, usage: out.usage, model: out.model };
}
