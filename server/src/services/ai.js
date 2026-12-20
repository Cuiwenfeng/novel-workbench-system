// DeepSeek AI 封装（OpenAI 兼容的 chat/completions 接口）
// 注意：环境变量在函数内读取，避免 ESM import 求值早于 dotenv.config()
import { HttpError } from '../utils.js';

function cfg() {
  return {
    key: process.env.DEEPSEEK_API_KEY || '',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
    base: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, ''),
  };
}

export function aiStatus() {
  const c = cfg();
  return {
    configured: !!c.key,
    model: c.model,
    baseUrl: c.base,
    keyHint: c.key ? c.key.slice(0, 5) + '…' + c.key.slice(-4) : '',
  };
}

/**
 * 调 DeepSeek chat/completions
 * @param {object} opts { messages, temperature, maxTokens, json, timeoutMs }
 * @returns {Promise<{content:string, usage:object|null, model:string}>}
 */
export async function chat({ messages, temperature = 1.1, maxTokens = 2048, json = false, timeoutMs = 120000 }) {
  const c = cfg();
  if (!c.key) throw new HttpError(503, '未配置 DEEPSEEK_API_KEY：请在 server/.env 填写后重启服务');

  const payload = {
    model: c.model,
    messages,
    temperature,
    max_tokens: Math.min(8192, Math.max(16, Math.round(maxTokens))),
    stream: false,
  };
  if (json) payload.response_format = { type: 'json_object' };

  let res;
  try {
    res = await fetch(`${c.base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.key}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new HttpError(504, 'DeepSeek 响应超时（120 秒），请重试或减少携带的上下文');
    }
    throw new HttpError(502, '无法连接 DeepSeek 接口：' + (e && e.message ? e.message : e));
  }

  const text = await res.text();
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
    if (res.status === 429) throw new HttpError(429, 'DeepSeek 请求过于频繁或并发受限（429），请稍后再试');
    if (res.status === 400) throw new HttpError(502, 'DeepSeek 拒绝了请求（400）：' + msg);
    throw new HttpError(502, `DeepSeek 接口错误（${res.status}）：${msg}`);
  }

  const content =
    data && data.choices && data.choices[0] && data.choices[0].message ? String(data.choices[0].message.content || '') : '';
  if (!content.trim()) throw new HttpError(502, 'DeepSeek 返回了空内容，请重试');
  return { content: content.trim(), usage: (data && data.usage) || null, model: (data && data.model) || c.model };
}
