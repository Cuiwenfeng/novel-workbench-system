// 前端通用工具（与后端 utils 保持同一口径）
export function countWords(s) {
  return String(s || '').replace(/\s/g, '').length;
}

export function dateStr(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}

export function timeStr(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  return String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0') + ':' + String(dt.getSeconds()).padStart(2, '0');
}

export function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

export function truncate(s, n) {
  const str = String(s || '');
  return str.length > n ? str.slice(0, n) + '…' : str;
}

export function splitTags(t) {
  return String(t || '')
    .split(/[,，、]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function splitLines(t) {
  return String(t || '')
    .split(/\n|；|;/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      /* fallthrough */
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.top = '-999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (e) {
    ok = false;
  }
  ta.remove();
  return ok;
}

/* 段落级 LCS Diff（零依赖，供版本回滚与 AI 修改对比使用） */
export function diffParagraphs(oldText, newText) {
  const split = (s) =>
    String(s || '')
      .replace(/\r\n/g, '\n')
      .split(/\n+/)
      .map((x) => x.trim())
      .filter(Boolean);
  const a = split(oldText);
  const b = split(newText);
  const n = a.length;
  const m = b.length;
  // 极端超大文本降级为逐行对比避免内存爆炸
  if (n * m > 360000) {
    const out = [];
    const max = Math.max(n, m);
    for (let i = 0; i < max; i++) {
      if (a[i] === b[i]) out.push({ type: 'eq', text: a[i] });
      else {
        if (a[i] !== undefined) out.push({ type: 'del', text: a[i] });
        if (b[i] !== undefined) out.push({ type: 'add', text: b[i] });
      }
    }
    return out;
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'eq', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', text: a[i] });
      i++;
    } else {
      ops.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: 'del', text: a[i++] });
  while (j < m) ops.push({ type: 'add', text: b[j++] });
  return ops;
}

/* 容错定位正文片段（精确匹配优先，失败时忽略空白/换行差异精准定位） */
export function findFuzzyRange(content, target) {
  const src = String(content || '');
  const needle = String(target || '').trim();
  if (!src || !needle) return null;
  const exactIdx = src.indexOf(needle);
  if (exactIdx >= 0) return { start: exactIdx, end: exactIdx + needle.length };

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
  const end = posMap[ni + normNeedle.length - 1] + 1;
  return { start, end };
}

export function replaceFuzzy(content, target, replacement) {
  const range = findFuzzyRange(content, target);
  if (!range) return null;
  return content.slice(0, range.start) + replacement + content.slice(range.end);
}
