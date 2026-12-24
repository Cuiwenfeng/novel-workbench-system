// DeepSeek AI 封装（OpenAI 兼容的 chat/completions 接口）
// 注意：环境变量在函数内读取，避免 ESM import 求值早于 dotenv.config()
import { HttpError } from '../utils.js';

function cfg() {
  return {
    key: process.env.DEEPSEEK_API_KEY || '',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    writeModel: process.env.DEEPSEEK_WRITE_MODEL || process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    planModel: process.env.DEEPSEEK_PLAN_MODEL || process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    reviewModel: process.env.DEEPSEEK_REVIEW_MODEL || process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    base: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, ''),
  };
}

export function aiModels() {
  const c = cfg();
  return { chat: c.model, write: c.writeModel, plan: c.planModel, review: c.reviewModel };
}

export function aiStatus() {
  const c = cfg();
  return {
    configured: !!c.key,
    model: c.model,
    writeModel: c.writeModel,
    planModel: c.planModel,
    reviewModel: c.reviewModel,
    baseUrl: c.base,
    keyHint: c.key ? c.key.slice(0, 5) + '…' + c.key.slice(-4) : '',
  };
}

/**
 * 调 DeepSeek chat/completions
 * @param {object} opts { messages, temperature, topP, frequencyPenalty, presencePenalty, maxTokens, json, timeoutMs, model, disableThinking }
 * @returns {Promise<{content:string, usage:object|null, model:string}>}
 */
export async function chat({
  messages,
  temperature = 0.75,
  topP,
  frequencyPenalty,
  presencePenalty,
  maxTokens = 2048,
  json = false,
  timeoutMs = 120000,
  model,
  disableThinking = false,
}) {
  const c = cfg();
  if (!c.key) throw new HttpError(503, '未配置 DEEPSEEK_API_KEY：请在 server/.env 填写后重启服务');

  const chosenModel = model || c.model;
  const isReasoner = /reasoner|r1/i.test(chosenModel);
  const isV4 = /deepseek-(flash|v4)/i.test(chosenModel);
  // V4 系列（flash / v4-pro）默认开启思考模式，reasoning_tokens 会占用 max_tokens 配额，
  // 留出翻倍上限避免长章或 JSON 在思考阶段耗尽额度被截断（按实际输出计费，不增加额外费用）。
  const effectiveMaxTokens = isV4
    ? Math.min(32768, Math.max(2048, Math.round(maxTokens * 2)))
    : Math.min(8192, Math.max(16, Math.round(maxTokens)));
  // V4 模型思考模式开关：显式 disableThinking 时关闭思考（审稿/连续性等低温度 JSON 任务用，省时省 token）
  const wantNoThink = !!disableThinking && isV4;

  const payload = {
    model: chosenModel,
    messages,
    max_tokens: effectiveMaxTokens,
    stream: false,
  };
  if (!isReasoner) {
    payload.temperature = temperature;
    if (Number.isFinite(topP)) payload.top_p = topP;
    // 温和的重复惩罚有助于打破 LLM 句式/动作词复读惯性（仅正文生成传入，审稿/JSON 不传）
    if (Number.isFinite(frequencyPenalty) && frequencyPenalty !== 0) payload.frequency_penalty = frequencyPenalty;
    if (Number.isFinite(presencePenalty) && presencePenalty !== 0) payload.presence_penalty = presencePenalty;
    if (json) payload.response_format = { type: 'json_object' };
    if (wantNoThink) payload.thinking = { type: 'disabled' };
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastErr = null;
  // 网络偶发断开（TLS reset / fetch failed / 空响应）自动重试，最多 3 次；4xx 业务错误不重试
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch(`${c.base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.key}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const isTimeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      if (isTimeout) {
        lastErr = new HttpError(504, `DeepSeek 响应超时（${Math.round(timeoutMs / 1000)} 秒），已重试${attempt + 1}次`);
        if (attempt < 2) { await sleep(1500); continue; }
        throw lastErr;
      }
      lastErr = new HttpError(502, '无法连接 DeepSeek 接口：' + (e && e.message ? e.message : e));
      if (attempt < 2) { await sleep(1800 * (attempt + 1)); continue; }
      throw lastErr;
    }

    let text = '';
    try {
      text = await res.text();
    } catch (e) {
      lastErr = new HttpError(502, '读取 DeepSeek 响应中断：' + (e && e.message ? e.message : e));
      if (attempt < 2) { await sleep(1800 * (attempt + 1)); continue; }
      throw lastErr;
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      data = null;
    }

    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || String(text || '').slice(0, 300) || `HTTP ${res.status}`;
      if (res.status === 401) throw new HttpError(502, 'DeepSeek API Key 无效或已失效（401）');
      if (res.status === 402) throw new HttpError(502, 'DeepSeek 账户余额不足（402）');
      if (res.status === 429) {
        lastErr = new HttpError(429, 'DeepSeek 请求过于频繁或并发受限（429），请稍后再试');
        if (attempt < 2) { await sleep(3000 * (attempt + 1)); continue; }
        throw lastErr;
      }
      if (res.status === 400) throw new HttpError(502, 'DeepSeek 拒绝了请求（400）：' + msg);
      lastErr = new HttpError(502, `DeepSeek 接口错误（${res.status}）：${msg}`);
      if (res.status >= 500 && attempt < 2) { await sleep(1800 * (attempt + 1)); continue; }
      throw lastErr;
    }

    const content =
      data && data.choices && data.choices[0] && data.choices[0].message ? String(data.choices[0].message.content || '') : '';
    if (!content.trim()) {
      lastErr = new HttpError(502, 'DeepSeek 返回了空内容，请重试');
      if (attempt < 2) { await sleep(1200); continue; }
      throw lastErr;
    }
    return { content: content.trim(), usage: (data && data.usage) || null, model: (data && data.model) || c.model };
  }
  throw lastErr || new HttpError(502, 'DeepSeek 调用失败');
}
