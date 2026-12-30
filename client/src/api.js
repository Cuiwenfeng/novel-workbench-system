// 轻量 REST 客户端：统一前缀 /api、JSON 序列化、错误信息透传
const BASE = '/api';

async function request(path, options = {}) {
  const opts = { ...options, headers: { ...(options.headers || {}) } };
  if (opts.body !== undefined && typeof opts.body !== 'string') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  let res;
  try {
    res = await fetch(BASE + path, opts);
  } catch (e) {
    if (e && e.name === 'AbortError') {
      const err = new Error('已取消请求');
      err.name = 'AbortError';
      throw err;
    }
    throw new Error('无法连接后端服务，请确认 server 已启动（端口 3001）');
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = text;
    }
  }
  if (!res.ok) {
    const msg = (data && data.error) || `请求失败（HTTP ${res.status}）`;
    throw new Error(msg);
  }
  return data;
}

// 文件上传（multipart/form-data，不设置 Content-Type，由浏览器带 boundary）
async function upload(path, formData) {
  let res;
  try {
    res = await fetch(BASE + path, { method: 'POST', body: formData });
  } catch (e) {
    throw new Error('无法连接后端服务，请确认 server 已启动（端口 3001）');
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = text;
    }
  }
  if (!res.ok) {
    const msg = (data && data.error) || `上传失败（HTTP ${res.status}）`;
    throw new Error(msg);
  }
  return data;
}

export const api = {
  get: (path, opts) => request(path, opts),
  post: (path, body, opts = {}) => request(path, { ...opts, method: 'POST', body: body === undefined ? {} : body }),
  patch: (path, body, opts = {}) => request(path, { ...opts, method: 'PATCH', body: body || {} }),
  del: (path, opts = {}) => request(path, { ...opts, method: 'DELETE' }),
  upload: (path, formData) => upload(path, formData),
};
