<script setup>
import { computed, reactive, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { countWords, dateStr, timeStr, fmtNum, fmtTime, copyText, truncate } from '../utils.js';

const store = useAppStore();
const router = useRouter();

const ch = computed(() => store.activeChapter || null);
const readMin = computed(() => Math.max(1, Math.round(countWords(ch.value ? ch.value.content : '') / 400)));

/* ---------- 全库资料串联状态 ---------- */
const dbSources = computed(() => [
  { k: '大纲/资料', n: store.library.length },
  { k: '章节', n: store.chapters.length },
  { k: '人物', n: store.characters.length },
  { k: '世界观', n: store.settings.length },
  { k: '时间线', n: store.timeline.length },
  { k: '伏笔', n: store.foreshadow.length },
  { k: '记忆', n: store.memory.length },
]);

/* ---------- AI 改稿一键撤回栈（按章节） ---------- */
const undoMap = reactive({});
const canUndo = computed(() => !!(ch.value && undoMap[ch.value.id] && undoMap[ch.value.id].length));

function pushUndo(c, label) {
  if (!c || !c.id) return;
  if (!undoMap[c.id]) undoMap[c.id] = [];
  undoMap[c.id].push({ content: c.content || '', summary: c.summary || '', label });
  if (undoMap[c.id].length > 15) undoMap[c.id].shift();
}

function applyBodyContent(c, nextContent) {
  const oldWc = countWords(c.content);
  c.content = nextContent;
  const newWc = countWords(c.content);
  c.wordCount = newWc;
  const k = dateStr();
  const log = { ...(store.project.dailyLog || {}) };
  log[k] = Math.max(0, (Number(log[k]) || 0) + (newWc - oldWc));
  store.project.dailyLog = log;
}

async function undoLastAiEdit() {
  const c = ch.value;
  if (!c || !undoMap[c.id] || !undoMap[c.id].length) return;
  const snap = undoMap[c.id].pop();
  applyBodyContent(c, snap.content);
  c.summary = snap.summary;
  await flushNow();
  store.toast(`已撤回「${snap.label}」`);
}

/* ---------- 自动保存：500ms 防抖 + 串行队列 + 循环吸收最新输入 ---------- */
let saveTimer = null;
let savePromise = null;
let lastSaved = { id: null, content: '', title: '', summary: '' };

function isDirty(c) {
  return (
    !!c &&
    (lastSaved.id !== c.id || lastSaved.content !== c.content || lastSaved.title !== c.title || lastSaved.summary !== c.summary)
  );
}

function schedule(delay = 500) {
  clearTimeout(saveTimer);
  store.saveLabel = '有未保存修改…';
  saveTimer = setTimeout(() => {
    flush();
  }, delay);
}

function flush() {
  clearTimeout(saveTimer);
  if (savePromise) return savePromise;
  const c = ch.value;
  if (!c || !c.id) return Promise.resolve();
  savePromise = runSave(c).finally(() => {
    savePromise = null;
  });
  return savePromise;
}

async function runSave(c) {
  store.saveLabel = '保存中…';
  try {
    let guard = 0;
    while (guard++ < 20) {
      const sent = { id: c.id, content: c.content, title: c.title, summary: c.summary };
      const res = await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, {
        content: sent.content,
        title: sent.title || '新章节',
        summary: sent.summary,
      });
      lastSaved = { ...sent, title: res.item.title };
      if (store.activeChapterId === c.id) {
        c.wordCount = res.item.wordCount;
        c.updatedAt = res.item.updatedAt;
        if (res.dailyLog) store.project.dailyLog = res.dailyLog;
      }
      if (c.content === sent.content && c.title === sent.title && c.summary === sent.summary) break;
    }
    store.saveLabel = '已自动保存 ' + timeStr();
  } catch (e) {
    store.saveLabel = '保存失败，请检查后端服务';
    store.toast('保存失败：' + e.message, 'err');
  }
}

async function flushNow() {
  clearTimeout(saveTimer);
  if (savePromise) await savePromise;
  const c = ch.value;
  if (c && isDirty(c)) await flush();
}

/* ---------- 输入处理 ---------- */
function onBodyInput(e) {
  const c = ch.value;
  if (!c) return;
  const oldWc = countWords(c.content);
  c.content = e.target.value;
  const newWc = countWords(c.content);
  c.wordCount = newWc;
  // 本地即时反馈今日码字；服务端 PATCH 返回的 dailyLog 会覆盖为权威值
  const k = dateStr();
  const log = { ...(store.project.dailyLog || {}) };
  log[k] = Math.max(0, (Number(log[k]) || 0) + (newWc - oldWc));
  store.project.dailyLog = log;
  schedule();
}

function onTitleInput(e) {
  const c = ch.value;
  if (!c) return;
  c.title = e.target.value;
  schedule();
}

function onSummaryInput(e) {
  const c = ch.value;
  if (!c) return;
  c.summary = e.target.value;
  schedule();
}

async function onStatusChange(e) {
  const c = ch.value;
  if (!c) return;
  const prev = c.status;
  const status = e.target.value;
  c.status = status;
  try {
    await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, { status });
    store.saveLabel = '已自动保存 ' + timeStr();
    if (status === '定稿') {
      store.toast('已定稿，正在同步本章时间线…');
      syncCurrentTimeline(true);
    }
  } catch (err) {
    c.status = prev;
    store.toast('状态保存失败：' + err.message, 'err');
  }
}

async function selectChapter(id) {
  if (!ch.value || ch.value.id === id) return;
  await flushNow();
  if (ai.open) ai.open = false;
  store.activeChapterId = id;
}

async function createChapter() {
  await flushNow();
  try {
    await store.createChapter();
    await nextTick();
    const el = document.getElementById('chapter-title');
    if (el) {
      el.focus();
      el.select();
    }
  } catch (e) {
    store.toast('新建章节失败：' + e.message, 'err');
  }
}

function goContext() {
  if (ch.value) store.ctx.chapterId = ch.value.id;
  router.push('/context');
}

/* ---------- AI 助手（DeepSeek） ---------- */
const AI_TASKS = [
  { k: 'fromSummary', label: '按思路完善整章', hint: '结合总纲、本章简介与上方写作思路，完善 2500—3000 字完整章节', words: 2800, presets: [2500, 2800, 3000] },
  { k: 'continue', label: '按思路续写', hint: '接当前正文继续往下写', words: 1000, presets: [800, 1200, 2000, 2800] },
  { k: 'polish', label: '润色去 AI 味', hint: '只改语言，去 AI 感叹与现代词', words: 0, presets: [] },
  { k: 'check', label: '一致性检查', hint: 'AI 味 / 现代词 / 人设 / 史实 / 伏笔', words: 0, presets: [] },
  { k: 'free', label: '自由指令', hint: '按你的要求协助', words: 0, presets: [] },
];
const ai = reactive({
  open: false,
  task: 'fromSummary',
  instruction: '',
  withLibrary: true,
  loading: false,
  result: '',
  error: '',
  meta: '',
  targetWords: 2800,
  // 章节写作思路（打开 AI 助手自动按总纲 + 本章简介生成并缓存）
  plan: '',
  planLoading: false,
  planError: '',
  planCached: false,
  planExpanded: true,
  planChapterId: null,
});
let planSeq = 0;
const aiSummaryBusy = ref(false);
const tlBusy = ref(false);

const activeAiTask = computed(() => AI_TASKS.find((x) => x.k === ai.task) || AI_TASKS[0]);

function selectAiTask(k) {
  ai.task = k;
  const t = AI_TASKS.find((x) => x.k === k);
  ai.targetWords = t ? t.words : 0;
  ai.result = '';
  ai.error = '';
  ai.meta = '';
}

async function loadChapterPlan(force = false) {
  const c = ch.value;
  if (!c || !store.currentId) return;
  const mySeq = ++planSeq;
  ai.planLoading = true;
  ai.planError = '';
  ai.planChapterId = c.id;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/plan`, {
      chapterId: c.id,
      force,
      withLibrary: ai.withLibrary,
      instruction: force ? ai.instruction.trim() : '',
    });
    if (mySeq !== planSeq) return;
    ai.plan = res.plan || '';
    ai.planCached = !!res.cached;
    c.writingPlan = ai.plan;
  } catch (e) {
    if (mySeq !== planSeq) return;
    ai.planError = e.message || '生成本章写作思路失败';
  } finally {
    if (mySeq === planSeq) ai.planLoading = false;
  }
}

async function saveEditedPlan() {
  const c = ch.value;
  if (!c || !store.currentId || ai.planLoading) return;
  const val = String(ai.plan || '').trim();
  if (val === String(c.writingPlan || '').trim()) return;
  c.writingPlan = val;
  try {
    await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, { writingPlan: val });
  } catch (e) {
    /* 静默失败，点击生成正文时还会把最新 writingPlan 一起提交 */
  }
}

function openAi() {
  if (!ch.value) return;
  const c = ch.value;
  ai.result = '';
  ai.error = '';
  ai.meta = '';
  ai.planExpanded = true;
  // 本章不足 1800 字 → 默认「按思路完善整章（2800 字）」；已写较长 → 默认「按思路续写」
  selectAiTask(countWords(c.content) < 1800 ? 'fromSummary' : 'continue');
  if (ai.planChapterId !== c.id) {
    ai.plan = c.writingPlan || '';
    ai.planError = '';
    ai.planCached = false;
  }
  ai.open = true;
  // 打开即自动根据总纲与本章简介生成（或命中缓存秒开）本章写作思路
  loadChapterPlan(false);
}

function closeAi() {
  if (ai.loading) return;
  ai.open = false;
}

async function runAi() {
  const c = ch.value;
  if (!c || ai.loading || ai.planLoading) return;
  ai.loading = true;
  ai.result = '';
  ai.error = '';
  ai.meta = '';
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/write`, {
      chapterId: c.id,
      task: ai.task,
      instruction: ai.instruction.trim(),
      writingPlan: ai.plan.trim(),
      targetWords: ai.targetWords || (ai.task === 'fromSummary' ? 2800 : 1000),
      withLibrary: ai.withLibrary,
    });
    if (ai.plan.trim()) c.writingPlan = ai.plan.trim();
    ai.result = res.content || '';
    if (ai.result) ai.planExpanded = false; // 生成正文后自动折叠思路，方便审阅正文
    const u = res.usage || {};
    ai.meta = `模型 ${res.model || 'deepseek'} · 生成 ${fmtNum(countWords(ai.result))} 字 · 全库上下文 ${fmtNum(res.contextWords || 0)} 字 · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
    if (!ai.result) ai.error = 'AI 没有返回内容，请重试';
  } catch (e) {
    ai.error = e.message || '生成失败';
  } finally {
    ai.loading = false;
  }
}

async function aiAppend() {
  const c = ch.value;
  if (!c || !ai.result.trim() || ai.loading) return;
  pushUndo(c, 'AI 助手追加正文');
  const base = c.content.replace(/\s+$/, '');
  applyBodyContent(c, (base ? base + '\n\n' : '') + ai.result.trim());
  ai.open = false;
  await flushNow();
  store.toast('已追加到正文并保存（可点顶部「↶ 撤回」还原）');
}

async function aiReplace() {
  const c = ch.value;
  if (!c || !ai.result.trim() || ai.loading) return;
  if (
    c.content.trim() &&
    !window.confirm(`确定用 AI 结果替换本章正文？（${fmtNum(countWords(c.content))} 字 → ${fmtNum(countWords(ai.result))} 字，替换后可点「↶ 撤回」还原）`)
  ) {
    return;
  }
  pushUndo(c, 'AI 助手写入整章');
  applyBodyContent(c, ai.result.trim());
  ai.open = false;
  await flushNow();
  store.toast('整章正文已写入并保存（可点「↶ 撤回」还原）');
}

async function copyAi() {
  if (!ai.result) return;
  const ok = await copyText(ai.result);
  store.toast(ok ? '已复制 AI 结果' : '复制失败，请手动选择复制', ok ? 'ok' : 'err');
}

/* ---------- 边写边聊：实时讨论与改稿 ---------- */
const discussListEl = ref(null);
const discuss = reactive({
  open: false,
  loading: false,
  sending: false,
  input: '',
  withLibrary: true,
  messages: [],
  error: '',
  meta: '',
  selection: '',
  liveSelection: '',
  loadedChapterId: null,
});

const DISCUSS_QUICK = [
  { label: '对照全库核查设定', text: '请对照数据库里的大纲、人物库、世界观、时间线和伏笔台，检查当前章节有没有人物口吻、史实年份或设定冲突。' },
  { label: '讨论下一步怎么写', text: '结合本章细纲、全库伏笔和下一章预告，讨论一下接下来怎么推进更有张力，给 2—3 个具体方案。' },
  { label: '润色文字', text: '请按写作约定润色这段文字：去掉现代词和多余心理描写，对话更短促克制，直接给出修改稿。' },
  { label: '强化动作与钩子', text: '把当前内容里的平淡叙述改成具体动作和物件细节，并在结尾留一个更硬的钩子，直接给出修改稿。' },
  { label: '按细纲写一段', text: '严格按大纲、人物库和本章摘要，接着写出下一段正文（约 600 字），直接给出可追加的正文。' },
];

const EDIT_MODE_LABEL = {
  replace_selection: '建议替换选段',
  replace_all: '建议修改正文',
  append: '建议追加正文',
  summary: '建议修改摘要',
};

function hydrateMsg(m) {
  return { ...m, draftText: m.editText || '' };
}

function scrollDiscussBottom() {
  nextTick(() => {
    const el = discussListEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

async function loadDiscussions(chapterId) {
  if (!chapterId || !store.currentId) return;
  discuss.loading = true;
  discuss.error = '';
  try {
    const list = await api.get(`/projects/${store.currentId}/chapters/${chapterId}/discussions`);
    if (ch.value && ch.value.id === chapterId) {
      discuss.messages = (list || []).map(hydrateMsg);
      discuss.loadedChapterId = chapterId;
      scrollDiscussBottom();
    }
  } catch (e) {
    discuss.error = '加载讨论记录失败：' + (e.message || '未知错误');
  } finally {
    discuss.loading = false;
  }
}

function toggleDiscuss() {
  if (!ch.value) return;
  discuss.open = !discuss.open;
  if (discuss.open) {
    flushNow();
    if (discuss.loadedChapterId !== ch.value.id) {
      loadDiscussions(ch.value.id);
    } else {
      scrollDiscussBottom();
    }
  }
}

watch(
  () => ch.value && ch.value.id,
  (id) => {
    discuss.selection = '';
    discuss.liveSelection = '';
    discuss.error = '';
    discuss.meta = '';
    if (!id) {
      discuss.messages = [];
      discuss.loadedChapterId = null;
      return;
    }
    if (discuss.open) {
      loadDiscussions(id);
    } else {
      discuss.messages = [];
      discuss.loadedChapterId = null;
    }
  }
);

function onEditorSelect(e) {
  const el = e && e.target;
  if (!el) return;
  const start = el.selectionStart || 0;
  const end = el.selectionEnd || 0;
  const picked = end > start ? String(el.value || '').slice(start, end).trim() : '';
  discuss.liveSelection = picked.length >= 2 ? picked : '';
}

function quoteLiveSelection() {
  if (!discuss.liveSelection) return;
  discuss.selection = discuss.liveSelection;
  if (!discuss.open) toggleDiscuss();
}

function clearSelectionQuote() {
  discuss.selection = '';
}

function findSelectionForMsg(msgIndex) {
  // 向上找紧邻的用户消息里是否带了引用选段
  for (let i = msgIndex - 1; i >= 0; i--) {
    const m = discuss.messages[i];
    if (m.role === 'user') return m.selection || '';
  }
  return '';
}

function canReplaceSelection(msgIndex) {
  const c = ch.value;
  if (!c) return false;
  const sel = findSelectionForMsg(msgIndex) || discuss.selection || discuss.liveSelection;
  return !!(sel && c.content && c.content.includes(sel));
}

async function sendDiscuss(presetText = '') {
  const c = ch.value;
  if (!c || discuss.sending) return;
  const text = String(presetText || discuss.input || '').trim();
  if (!text) return;

  discuss.sending = true;
  discuss.error = '';
  const quoted = discuss.selection || '';
  if (!presetText) discuss.input = '';
  discuss.selection = '';

  // 乐观展示用户消息，让界面立刻有反馈
  const tempUser = { id: 'tmp_' + Date.now(), role: 'user', content: text, selection: quoted, pending: true };
  discuss.messages.push(tempUser);
  scrollDiscussBottom();

  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/discuss`, {
      chapterId: c.id,
      message: text,
      selection: quoted,
      withLibrary: discuss.withLibrary,
    });
    // 用后端持久化消息替换临时消息
    const idx = discuss.messages.indexOf(tempUser);
    if (idx >= 0) discuss.messages.splice(idx, 1, hydrateMsg(res.userMsg), hydrateMsg(res.assistantMsg));
    else discuss.messages.push(hydrateMsg(res.userMsg), hydrateMsg(res.assistantMsg));
    const u = res.usage || {};
    discuss.meta = `全库上下文 ${fmtNum(res.contextWords || 0)} 字 · 本轮 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
    scrollDiscussBottom();
  } catch (e) {
    const idx = discuss.messages.indexOf(tempUser);
    if (idx >= 0) discuss.messages.splice(idx, 1);
    if (!presetText) discuss.input = text;
    if (quoted) discuss.selection = quoted;
    discuss.error = e.message || '发送失败';
  } finally {
    discuss.sending = false;
  }
}

function onDiscussKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendDiscuss();
  }
}

async function clearDiscuss() {
  const c = ch.value;
  if (!c || !discuss.messages.length || discuss.sending) return;
  if (!window.confirm('清空当前章节的讨论记录？（不影响章节正文）')) return;
  try {
    await api.del(`/projects/${store.currentId}/chapters/${c.id}/discussions`);
    discuss.messages = [];
    discuss.meta = '';
    store.toast('已清空本章讨论记录');
  } catch (e) {
    store.toast('清空失败：' + e.message, 'err');
  }
}

async function applyDiscussEdit(msg, msgIndex, mode) {
  const c = ch.value;
  if (!c) return;
  const text = String(msg.draftText ?? msg.editText ?? '').trim();
  if (!text) return;

  if (mode === 'replace_selection') {
    const orig = findSelectionForMsg(msgIndex) || discuss.selection || discuss.liveSelection;
    if (!orig || !c.content.includes(orig)) {
      store.toast('未在正文中找到原选中片段（可能已被手动改过），请使用「替换正文」或复制手动粘贴', 'err');
      return;
    }
    pushUndo(c, '讨论改稿 · 替换选段');
    applyBodyContent(c, c.content.replace(orig, text));
    discuss.liveSelection = '';
    store.toast('已精准替换选中片段并保存（可点「↶ 撤回」还原）');
  } else if (mode === 'replace_all') {
    if (c.content.trim() && !window.confirm(`用修改稿替换本章正文？（${fmtNum(countWords(c.content))} 字 → ${fmtNum(countWords(text))} 字，可随时点「↶ 撤回」还原）`)) {
      return;
    }
    pushUndo(c, '讨论改稿 · 替换正文');
    applyBodyContent(c, text);
    store.toast('已替换本章正文并保存（可点「↶ 撤回」还原）');
  } else if (mode === 'append') {
    pushUndo(c, '讨论改稿 · 追加正文');
    const base = c.content.replace(/\s+$/, '');
    applyBodyContent(c, (base ? base + '\n\n' : '') + text);
    store.toast('已追加到正文末尾并保存（可点「↶ 撤回」还原）');
  } else if (mode === 'summary') {
    pushUndo(c, '讨论改稿 · 更新摘要');
    c.summary = text;
    store.toast('已更新本章摘要并保存（可点「↶ 撤回」还原）');
  }

  await flushNow();
  msg.applied = true;
  if (msg.id && !String(msg.id).startsWith('tmp_')) {
    api.patch(`/projects/${store.currentId}/chapters/${c.id}/discussions/${msg.id}`, { applied: true }).catch(() => {});
  }
}

async function copyDiscussText(text) {
  if (!text) return;
  const ok = await copyText(text);
  store.toast(ok ? '已复制到剪贴板' : '复制失败', ok ? 'ok' : 'err');
}

function askToWriteEdit() {
  sendDiscuss('请按你刚才的讨论方案，直接写出可直接应用到正文的修改稿。');
}

async function aiSummarize() {
  const c = ch.value;
  if (!c || aiSummaryBusy.value) return;
  if (!c.content.trim()) {
    store.toast('本章还没有正文，无法提炼摘要', 'err');
    return;
  }
  aiSummaryBusy.value = true;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/summary`, { chapterId: c.id });
    c.summary = String(res.summary || '').trim();
    await flushNow();
    store.toast('已提炼本章摘要（' + fmtNum(countWords(c.summary)) + ' 字）');
  } catch (e) {
    store.toast('提炼摘要失败：' + e.message, 'err');
  } finally {
    aiSummaryBusy.value = false;
  }
}

/* ---------- 同步本章时间线（AI 从正文 / 摘要提取故事事件） ---------- */
async function syncCurrentTimeline(auto = false) {
  const c = ch.value;
  if (!c || tlBusy.value) return;
  if (!(c.content || '').trim() && !(c.summary || '').trim()) {
    if (!auto) store.toast('本章还没有正文或摘要，无法同步时间线', 'err');
    return;
  }
  tlBusy.value = true;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/timeline/sync`, { chapterId: c.id });
    await store.reload('timeline');
    if (res.chaptersSkipped) {
      store.toast('本章时间线已是最新（内容未变化）');
    } else {
      const src = res.events && res.events[0] ? res.events[0].source : '';
      store.toast(`已同步本章时间线：${res.created || 0} 条事件${src ? '（' + src + '）' : ''}`);
    }
  } catch (e) {
    store.toast('时间线同步失败：' + (e.message || '未知错误'), 'err');
  } finally {
    tlBusy.value = false;
  }
}

/* ---------- 生命周期 ---------- */
function onKeydown(e) {
  if (e.key === 'Escape' && ai.open) {
    closeAi();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 's') {
    e.preventDefault();
    flushNow().then(() => store.toast('已保存'));
  }
}
function onBeforeUnload() {
  const c = ch.value;
  if (c && isDirty(c)) flush();
}

onMounted(() => {
  store.flushHook = flushNow;
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('beforeunload', onBeforeUnload);
});
onBeforeUnmount(() => {
  if (store.flushHook === flushNow) store.flushHook = null;
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('beforeunload', onBeforeUnload);
});
onBeforeRouteLeave(async () => {
  store.focus = false;
  ai.open = false;
  await flushNow();
});

const dotClass = (s) => ({ 草稿: 'st-draft', 修订: 'st-revise', 定稿: 'st-done' }[s] || 'st-draft');
</script>

<template>
  <section class="view writing-view">
    <!-- 空状态 -->
    <div v-if="!ch" class="empty writing-empty">
      <div class="em-ico">✎</div>
      <h3>还没有章节</h3>
      <p>新建第一章，开始写《{{ store.project ? store.project.title : '' }}》。</p>
      <button class="btn btn-neon btn-lg" @click="createChapter">＋ 新建第一章</button>
    </div>

    <div v-else class="writing-layout">
      <!-- 章节目录 -->
      <aside class="chapter-rail panel">
        <div class="rail-head">
          <span>章节目录 · {{ store.chapters.length }}</span>
          <button class="btn btn-sm btn-neon" @click="createChapter">＋ 新章</button>
        </div>
        <div class="chapter-list">
          <div
            v-for="c in store.chapters"
            :key="c.id"
            class="chapter-item"
            :class="{ active: c.id === ch.id }"
            @click="selectChapter(c.id)"
          >
            <div class="ci-top">
              <span class="st-dot" :class="dotClass(c.status)"></span>
              <span class="ci-title">{{ c.title }}</span>
            </div>
            <div class="ci-meta">{{ fmtNum(countWords(c.content)) }} 字 · {{ c.status }}</div>
          </div>
        </div>
      </aside>

      <!-- 编辑器 -->
      <section class="editor-wrap panel">
        <div class="editor-head">
          <input
            id="chapter-title"
            class="chapter-title-input"
            :value="ch.title"
            placeholder="章节标题"
            spellcheck="false"
            @input="onTitleInput"
          />
          <select class="editor-select" :value="ch.status" title="写作状态" @change="onStatusChange">
            <option v-for="s in ['草稿', '修订', '定稿']" :key="s" :value="s">{{ s }}</option>
          </select>
          <button v-if="canUndo" class="btn btn-sm btn-undo" title="撤回上一次 AI 对正文或摘要的修改" @click="undoLastAiEdit">
            ↶ 撤回
          </button>
          <button class="btn btn-sm" @click="store.openModal('chapter', ch)">章节设置</button>
          <button class="btn btn-sm btn-ai" title="串联全库资料：续写 / 写初稿 / 润色 / 一致性检查" @click="openAi">✦ AI 助手</button>
          <button
            class="btn btn-sm btn-discuss"
            :class="{ active: discuss.open }"
            title="边写边和 AI 讨论剧情、查设定、随时一键修改正文"
            @click="toggleDiscuss"
          >
            💬 讨论改稿<span v-if="discuss.messages.length" class="btn-badge">{{ discuss.messages.length }}</span>
          </button>
          <button class="btn btn-sm" :disabled="tlBusy" title="用 AI 从本章正文（无正文时用摘要）提取时间线事件，写入「时间线 → 故事线」" @click="syncCurrentTimeline(false)">
            {{ tlBusy ? '同步中…' : '⟳ 时间线' }}
          </button>
          <button class="btn btn-sm btn-pink" @click="goContext">⚡ 上下文包</button>
          <button class="btn btn-sm" title="隐藏侧栏进入专注写作" @click="store.focus = !store.focus">◎ 专注</button>
        </div>

        <textarea
          id="chapter-body"
          class="chapter-body"
          spellcheck="false"
          placeholder="从这里开始写……（点右上角「✦ AI 助手」全库起稿，或点「💬 讨论改稿」边写边聊、随时修改正文）"
          :value="ch.content"
          @input="onBodyInput"
          @mouseup="onEditorSelect"
          @keyup="onEditorSelect"
          @select="onEditorSelect"
        ></textarea>

        <div class="summary-box">
          <div class="summary-head">
            <label>本章摘要（写给记忆库：发生了什么、留下什么钩子。生成上下文包时会自动带上）</label>
            <button
              class="btn btn-sm btn-ai"
              :disabled="aiSummaryBusy || !ch.content.trim()"
              :title="ch.content.trim() ? '用 DeepSeek 根据本章正文提炼摘要，写入记忆' : '本章还没有正文'"
              @click="aiSummarize"
            >
              {{ aiSummaryBusy ? '提炼中…' : '✦ AI 提炼摘要' }}
            </button>
          </div>
          <textarea
            class="chapter-summary"
            placeholder="例：沈砚舟在月港码头发现有人盯梢，决定先不动声色…"
            :value="ch.summary"
            @input="onSummaryInput"
          ></textarea>
        </div>

        <div class="editor-foot">
          <span id="wc-live">字数 {{ fmtNum(countWords(ch.content)) }}</span>
          <span>约 {{ readMin }} 分钟读完</span>
          <span>更新于 {{ fmtTime(ch.updatedAt) }}</span>
          <span v-if="discuss.liveSelection" class="sel-pill" @click="quoteLiveSelection">
            📎 已选 {{ fmtNum(countWords(discuss.liveSelection)) }} 字 · 点此带入讨论改稿
          </span>
          <span class="hint">文字自动保存到 MongoDB · Ctrl/⌘+S 立即保存</span>
        </div>
      </section>

      <!-- 右侧：边写边聊 · 实时讨论与改稿面板 -->
      <aside v-if="discuss.open" class="discuss-rail panel">
        <div class="discuss-head">
          <div class="discuss-title">
            <span>💬 写作讨论与改稿</span>
            <small>串联全库资料 · 随时修改正文</small>
          </div>
          <div class="discuss-head-actions">
            <button v-if="canUndo" class="btn btn-sm btn-undo" title="撤回上一次 AI 改稿" @click="undoLastAiEdit">↶ 撤回</button>
            <button class="btn btn-sm" :disabled="!discuss.messages.length || discuss.sending" title="清空本章讨论记录" @click="clearDiscuss">
              清空
            </button>
            <button class="icon-btn" title="收起讨论栏" @click="discuss.open = false">✕</button>
          </div>
        </div>

        <!-- 已串联的全库资料条 -->
        <div class="db-strip">
          <span class="db-strip-tag">已串联全库</span>
          <span v-for="s in dbSources" :key="s.k" class="db-chip" :class="{ off: s.k === '大纲/资料' && !discuss.withLibrary }">
            {{ s.k }} {{ s.n }}
          </span>
          <label class="db-lib-toggle" title="默认开启：把总纲全文、历史人物使用表与考据资料一并交给 AI，防止乱造设定">
            <input type="checkbox" v-model="discuss.withLibrary" :disabled="discuss.sending" />
            <span>含总纲资料</span>
          </label>
        </div>

        <!-- 快捷讨论胶囊 -->
        <div class="discuss-quick">
          <button
            v-for="q in DISCUSS_QUICK"
            :key="q.label"
            class="dq-btn"
            :disabled="discuss.sending"
            @click="sendDiscuss(q.text)"
          >
            {{ q.label }}
          </button>
        </div>

        <!-- 消息流 -->
        <div ref="discussListEl" class="discuss-list">
          <div v-if="discuss.loading" class="discuss-empty">
            <div class="loader" style="width: 20px; height: 20px; border-width: 2px"></div>
            <span>加载本章讨论记录…</span>
          </div>
          <div v-else-if="!discuss.messages.length" class="discuss-empty">
            <div class="de-ico">💬</div>
            <p>随时讨论剧情、核对全库设定，或直接让 AI 帮你改稿。</p>
            <small>在左侧编辑器选中一段文字后，可点「引用选段」精准修改局部段落；所有改稿都支持一键应用与「↶ 撤回」。</small>
          </div>

          <div
            v-for="(m, idx) in discuss.messages"
            :key="m.id || idx"
            class="dmsg"
            :class="m.role === 'user' ? 'dmsg-user' : 'dmsg-ai'"
          >
            <div class="dmsg-head">
              <span class="dmsg-role">{{ m.role === 'user' ? '作者' : '✦ AI 搭档' }}</span>
              <span v-if="m.createdAt" class="dmsg-time">{{ fmtTime(m.createdAt) }}</span>
            </div>

            <div v-if="m.selection" class="dmsg-quote">
              <span class="dq-tag">引用选段 · {{ fmtNum(countWords(m.selection)) }} 字</span>
              <p>{{ truncate(m.selection, 120) }}</p>
            </div>

            <div class="dmsg-body">{{ m.content }}</div>

            <!-- AI 可直接应用的改稿卡片 -->
            <div v-if="m.role === 'assistant' && m.editText" class="dmsg-patch">
              <div class="dp-head">
                <span class="dp-badge">{{ EDIT_MODE_LABEL[m.editMode] || '修改稿' }}</span>
                <span class="dp-wc">{{ fmtNum(countWords(m.draftText)) }} 字（可直接微调）</span>
                <span v-if="m.applied" class="dp-applied">✓ 已应用</span>
              </div>
              <textarea v-model="m.draftText" class="dp-edit" rows="6" spellcheck="false"></textarea>
              <div class="dp-actions">
                <button
                  v-if="m.editMode === 'replace_selection' || canReplaceSelection(idx)"
                  class="btn btn-sm btn-neon"
                  @click="applyDiscussEdit(m, idx, 'replace_selection')"
                >
                  ✦ 精准替换选段
                </button>
                <button
                  v-if="m.editMode === 'summary'"
                  class="btn btn-sm btn-neon"
                  @click="applyDiscussEdit(m, idx, 'summary')"
                >
                  ↺ 更新本章摘要
                </button>
                <template v-else>
                  <button
                    class="btn btn-sm"
                    :class="m.editMode === 'replace_all' ? 'btn-neon' : ''"
                    @click="applyDiscussEdit(m, idx, 'replace_all')"
                  >
                    ✦ 替换正文
                  </button>
                  <button
                    class="btn btn-sm"
                    :class="m.editMode === 'append' ? 'btn-neon' : ''"
                    @click="applyDiscussEdit(m, idx, 'append')"
                  >
                    ＋ 追加末尾
                  </button>
                </template>
                <button class="btn btn-sm" @click="copyDiscussText(m.draftText)">复制</button>
              </div>
            </div>

            <!-- 普通讨论回复底部快捷操作 -->
            <div v-else-if="m.role === 'assistant'" class="dmsg-foot">
              <button class="link-btn" :disabled="discuss.sending" @click="askToWriteEdit">✎ 按此方案生成改稿</button>
              <button class="link-btn" @click="copyDiscussText(m.content)">复制</button>
            </div>
          </div>

          <div v-if="discuss.sending" class="ai-loading" style="padding: 6px 4px">
            <div class="loader"></div>
            <span>正在对照全库资料思考与起草…</span>
          </div>
          <div v-if="discuss.error" class="ai-error">⚠ {{ discuss.error }}</div>
        </div>

        <!-- 选段引用提示 + 输入区 -->
        <div class="discuss-compose">
          <div v-if="discuss.selection" class="discuss-sel active">
            <div class="ds-top">
              <span>📎 已引用选段（{{ fmtNum(countWords(discuss.selection)) }} 字）· AI 可精准改这段</span>
              <button class="link-btn" @click="clearSelectionQuote">取消</button>
            </div>
            <div class="ds-preview">{{ truncate(discuss.selection, 90) }}</div>
          </div>
          <div v-else-if="discuss.liveSelection" class="discuss-sel">
            <span>📎 正文已选中 {{ fmtNum(countWords(discuss.liveSelection)) }} 字</span>
            <button class="btn btn-sm btn-neon" @click="quoteLiveSelection">引用到讨论</button>
          </div>

          <div class="discuss-input-row">
            <textarea
              v-model="discuss.input"
              class="inp discuss-inp"
              rows="2"
              :disabled="discuss.sending"
              placeholder="输入讨论想法或修改要求（如：把开头改更有压迫感 / 这句对白太现代重写一下）· Enter 发送，Shift+Enter 换行"
              @keydown="onDiscussKeydown"
            ></textarea>
            <button class="btn btn-neon discuss-send" :disabled="discuss.sending || !discuss.input.trim()" @click="sendDiscuss()">
              {{ discuss.sending ? '…' : '发送' }}
            </button>
          </div>
          <div v-if="discuss.meta" class="discuss-meta">{{ discuss.meta }}</div>
        </div>
      </aside>
    </div>

    <!-- AI 写作助手面板 -->
    <div v-if="ai.open" class="modal-mask" @click.self="closeAi">
      <div class="modal ai-modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>✦ AI 写作助手 · {{ ch.title }}</h2>
          <button class="icon-btn" title="关闭 (Esc)" @click="closeAi">✕</button>
        </div>
        <div class="modal-body ai-panel-body">
          <div class="db-strip">
            <span class="db-strip-tag">已串联全库</span>
            <span v-for="s in dbSources" :key="s.k" class="db-chip" :class="{ off: s.k === '大纲/资料' && !ai.withLibrary }">
              {{ s.k }} {{ s.n }}
            </span>
          </div>

          <!-- 自动生成的本章写作思路（依据总纲 + 本章简介 + 全库资料） -->
          <div class="ai-plan-box">
            <div class="ai-plan-head">
              <span class="ap-title">📋 本章写作思路（按总纲与本章简介自动规划 · 2500—3000 字骨架）</span>
              <span v-if="ai.planLoading" class="ap-tag loading">生成中…</span>
              <span v-else-if="ai.plan && ai.planCached" class="ap-tag cached">已缓存</span>
              <span v-else-if="ai.plan" class="ap-tag">已生成 · 可直接修改</span>
              <div class="ap-actions">
                <button
                  class="btn btn-sm"
                  :disabled="ai.planLoading || ai.loading"
                  title="结合最新总纲、简介和下方补充要求重新生成本章思路"
                  @click="loadChapterPlan(true)"
                >
                  {{ ai.planLoading ? '生成中…' : '↻ 重新生成思路' }}
                </button>
                <button v-if="ai.plan" class="btn btn-sm" @click="copyDiscussText(ai.plan)">复制</button>
                <button class="btn btn-sm" @click="ai.planExpanded = !ai.planExpanded">
                  {{ ai.planExpanded ? '收起' : '展开' }}
                </button>
              </div>
            </div>
            <div v-if="ai.planLoading" class="ai-loading" style="padding: 8px 2px">
              <div class="loader"></div>
              <span>正在串联总纲、本章简介与全库资料，梳理本章 2500—3000 字写作思路…</span>
            </div>
            <div v-else-if="ai.planError" class="ai-error">⚠ {{ ai.planError }}</div>
            <textarea
              v-else-if="ai.planExpanded"
              v-model="ai.plan"
              class="ai-plan-edit"
              rows="7"
              spellcheck="false"
              placeholder="本章写作思路将自动显示在这里，你可以直接增删改节拍，下方点击生成正文时会严格按此思路执行…"
              @blur="saveEditedPlan"
            ></textarea>
          </div>

          <div class="ai-task-row">
            <button
              v-for="t in AI_TASKS"
              :key="t.k"
              class="ai-task"
              :class="{ active: ai.task === t.k }"
              :disabled="ai.loading"
              :title="t.hint"
              @click="selectAiTask(t.k)"
            >
              {{ t.label }}
            </button>
            <div v-if="activeAiTask.presets && activeAiTask.presets.length" class="ai-wc-row">
              <span class="hint">目标字数：</span>
              <button
                v-for="w in activeAiTask.presets"
                :key="w"
                class="wc-pill"
                :class="{ active: ai.targetWords === w }"
                :disabled="ai.loading"
                @click="ai.targetWords = w"
              >
                {{ w }} 字
              </button>
            </div>
          </div>

          <div class="hint" style="margin-top: -4px">
            <template v-if="ai.task === 'fromSummary'">
              将严格依据<b>上方写作思路 + 总纲 + 本章简介 + 全库资料</b>，写出约 <b>{{ ai.targetWords }} 字（2500—3000 字）</b>完整章节（若本章已有短草稿会自动衔接完善），去 AI 味、自然过渡、不强行留钩子。
            </template>
            <template v-else-if="ai.task === 'continue'">
              将承接本章已有正文，按上方写作思路续写约 <b>{{ ai.targetWords }} 字</b>。
            </template>
            <template v-else-if="ai.task === 'polish'">本次：润色本章全文，去 AI 感叹与现代词，不改情节与字数量级。</template>
            <template v-else-if="ai.task === 'check'">本次：对照全库资料输出一致性与去 AI 味检查报告（不改正文）。</template>
            <template v-else>本次：按你的自由指令结合全库资料与思路协助。</template>
          </div>

          <textarea
            v-model="ai.instruction"
            class="inp"
            rows="2"
            :disabled="ai.loading"
            placeholder="补充要求（可留空，修改思路或写正文都会优先遵守）：如「主角刚醒来要经历一番适应不要太突兀，不要无病呻吟的AI感叹和强行钩子」"
          ></textarea>

          <label class="toggle" style="padding-left: 0">
            <input type="checkbox" v-model="ai.withLibrary" :disabled="ai.loading || ai.planLoading" />
            <span class="tk"></span>
            <span class="tt">
              <b>全库串联：附带大纲与资料库（默认开启，含总纲、历史人物使用表与考据）</b>
              <small>默认全量带入，确保思路与正文严格按库里已有大纲与史实写作、绝不乱造</small>
            </span>
          </label>

          <div class="ai-result-actions">
            <button class="btn btn-neon" :disabled="ai.loading || ai.planLoading" @click="runAi">
              <template v-if="ai.planLoading">等待思路生成…</template>
              <template v-else-if="ai.loading">整章生成中…</template>
              <template v-else-if="ai.result">重新生成</template>
              <template v-else-if="ai.task === 'fromSummary'">✦ 按思路完善整章（约 {{ ai.targetWords }} 字）</template>
              <template v-else-if="ai.task === 'continue'">✦ 按思路续写（约 {{ ai.targetWords }} 字）</template>
              <template v-else>开始生成</template>
            </button>
            <span v-if="ai.meta" class="hint" style="align-self: center; margin-left: 4px">{{ ai.meta }}</span>
          </div>
          <div v-if="ai.loading" class="ai-loading">
            <div class="loader"></div>
            <span>DeepSeek 正在按思路与全库资料精写整章（2500—3000 字约需 30—90 秒，等待期间请勿关闭面板）…</span>
          </div>
          <div v-if="ai.error" class="ai-error">⚠ {{ ai.error }}</div>
          <template v-if="ai.result">
            <textarea v-model="ai.result" class="ai-result" rows="13" spellcheck="false"></textarea>
            <div class="ai-result-actions">
              <button
                v-if="ai.task === 'fromSummary' || ai.task === 'polish'"
                class="btn btn-neon"
                :disabled="ai.loading"
                @click="aiReplace"
              >
                ✦ 写入 / 替换本章正文
              </button>
              <button
                class="btn"
                :class="ai.task !== 'fromSummary' && ai.task !== 'polish' ? 'btn-neon' : ''"
                :disabled="ai.loading"
                @click="aiAppend"
              >
                ＋ 追加到正文末尾
              </button>
              <button
                v-if="ai.task !== 'fromSummary' && ai.task !== 'polish'"
                class="btn"
                :disabled="ai.loading"
                @click="aiReplace"
              >
                用它替换正文
              </button>
              <button class="btn" :disabled="ai.loading" @click="copyAi">复制</button>
              <span class="hint" style="align-self: center; margin-left: auto">{{ fmtNum(countWords(ai.result)) }} 字（可先在上方修改）</span>
            </div>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>
