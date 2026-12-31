<script setup>
import { computed, reactive, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { countWords, dateStr, timeStr, fmtNum, fmtTime, copyText, truncate, diffParagraphs, findFuzzyRange, replaceFuzzy } from '../utils.js';
import { MdEditor } from 'md-editor-v3';
import 'md-editor-v3/lib/style.css';

const store = useAppStore();
const router = useRouter();

const ch = computed(() => store.activeChapter || null);
const readMin = computed(() => Math.max(1, Math.round(countWords(ch.value ? ch.value.content : '') / 400)));

/* ---------- Markdown 编辑器（md-editor-v3）---------- */
const mdEditorRef = ref(null);
// 面向小说写作精简过的工具栏：只保留正文排版常用项
const mdToolbars = [
  'bold', 'underline', 'italic', 'strikeThrough', 'title', 'quote',
  'unorderedList', 'orderedList', 'task', '-',
  'revoke', 'next', '=', 'pageFullscreen', 'fullscreen', 'catalog',
];
const mdEditorPlaceholder = '从这里开始写……（点右上角「✦ AI 助手」全库起稿，或点「💬 讨论改稿」边写边聊、随时修改正文）';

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
  undoMap[c.id].push({ content: c.content || '', outline: c.outline || '', summary: c.summary || '', label });
  if (undoMap[c.id].length > 15) undoMap[c.id].shift();
  // 同时异步写入 MongoDB 版本快照，刷新浏览器后仍可回滚与 Diff 对比
  if (store.currentId && (String(c.content || '').trim() || String(c.outline || '').trim() || String(c.summary || '').trim())) {
    api
      .post(`/projects/${store.currentId}/chapters/${c.id}/revisions`, {
        label: label + '前',
        content: c.content || '',
        outline: c.outline || '',
        summary: c.summary || '',
      })
      .catch(() => {});
  }
}

/* ---------- 持久化版本历史与 Diff 回滚 ---------- */
const rev = reactive({
  open: false,
  loading: false,
  saving: false,
  restoring: false,
  list: [],
  selectedId: null,
  selected: null,
  detailLoading: false,
  onlyDiff: true,
});

const revDiffOps = computed(() => {
  if (!rev.selected || !ch.value) return [];
  return diffParagraphs(rev.selected.content || '', ch.value.content || '');
});
const revDiffStats = computed(() => {
  let add = 0;
  let del = 0;
  for (const op of revDiffOps.value) {
    if (op.type === 'add') add++;
    if (op.type === 'del') del++;
  }
  return { add, del };
});

async function openRevisions() {
  if (!ch.value || !store.currentId) return;
  rev.open = true;
  await loadRevisionList();
}

async function loadRevisionList() {
  const c = ch.value;
  if (!c || !store.currentId) return;
  rev.loading = true;
  try {
    rev.list = await api.get(`/projects/${store.currentId}/chapters/${c.id}/revisions`);
    if (rev.list.length) {
      const keep = rev.list.find((x) => x.id === rev.selectedId) || rev.list[0];
      await selectRevision(keep.id);
    } else {
      rev.selectedId = null;
      rev.selected = null;
    }
  } catch (e) {
    store.toast('加载版本历史失败：' + e.message, 'err');
  } finally {
    rev.loading = false;
  }
}

async function selectRevision(id) {
  const c = ch.value;
  if (!c || !id) return;
  rev.selectedId = id;
  rev.detailLoading = true;
  try {
    rev.selected = await api.get(`/projects/${store.currentId}/chapters/${c.id}/revisions/${id}`);
  } catch (e) {
    store.toast('读取快照详情失败：' + e.message, 'err');
  } finally {
    rev.detailLoading = false;
  }
}

async function saveManualRevision() {
  const c = ch.value;
  if (!c || rev.saving) return;
  const label = window.prompt('为当前版本快照起个标签（如：初稿定型 / 改对白前）：', '手动快照');
  if (label === null) return;
  rev.saving = true;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/chapters/${c.id}/revisions`, {
      label: label.trim() || '手动快照',
      force: true,
    });
    store.toast(res.skipped ? '当前内容已存在相同快照' : '已保存版本快照');
    await loadRevisionList();
  } catch (e) {
    store.toast('保存快照失败：' + e.message, 'err');
  } finally {
    rev.saving = false;
  }
}

async function restoreRevision() {
  const c = ch.value;
  if (!c || !rev.selected || rev.restoring) return;
  if (!window.confirm(`确定回滚到「${rev.selected.label}」（${fmtNum(rev.selected.wordCount)} 字）？当前内容会自动另存为「回滚前自动备份」。`)) return;
  rev.restoring = true;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/chapters/${c.id}/revisions/${rev.selected.id}/restore`);
    if (res.item) {
      applyBodyContent(c, res.item.content || '');
      c.outline = res.item.outline || '';
      c.summary = res.item.summary || '';
      c.updatedAt = res.item.updatedAt;
      syncLastSaved(c);
    }
    store.toast(`已回滚到「${rev.selected.label}」（原稿已自动备份）`);
    await loadRevisionList();
  } catch (e) {
    store.toast('回滚失败：' + e.message, 'err');
  } finally {
    rev.restoring = false;
  }
}

async function deleteRevision(id) {
  const c = ch.value;
  if (!c || !id) return;
  try {
    await api.del(`/projects/${store.currentId}/chapters/${c.id}/revisions/${id}`);
    await loadRevisionList();
  } catch (e) {
    store.toast('删除快照失败：' + e.message, 'err');
  }
}

/* ---------- 写作台右侧「📎 速查」抽屉（Codex + 伏笔雷达 + 上章） ---------- */
const codex = reactive({
  open: false,
  tab: 'foreshadow', // 'foreshadow' | 'chars' | 'settings' | 'prev'
  query: '',
});

function toggleCodex() {
  codex.open = !codex.open;
  if (codex.open && discuss.open) discuss.open = false;
}

const currentChIdx = computed(() => (ch.value ? store.chapters.findIndex((x) => x.id === ch.value.id) : -1));
const prevChapterObj = computed(() => (currentChIdx.value > 0 ? store.chapters[currentChIdx.value - 1] : null));
const chapterTitleOf = (id) => {
  const f = store.chapters.find((x) => x.id === id);
  return f ? f.title : '';
};

const codexForeshadows = computed(() => {
  const idx = currentChIdx.value;
  const idxOf = new Map(store.chapters.map((c, i) => [c.id, i]));
  const q = codex.query.trim().toLowerCase();
  return store.foreshadow
    .map((f) => {
      const pIdx = idxOf.has(f.plantedChapter) ? idxOf.get(f.plantedChapter) : -99;
      const rIdx = idxOf.has(f.payoffChapter) ? idxOf.get(f.payoffChapter) : -99;
      const isRelated = idx >= 0 && ((pIdx >= idx - 1 && pIdx <= idx + 1) || (rIdx >= idx - 1 && rIdx <= idx + 2));
      return { ...f, isRelated, plantedTitle: chapterTitleOf(f.plantedChapter) || f.plantedLabel || '', payoffTitle: chapterTitleOf(f.payoffChapter) || f.payoffLabel || '' };
    })
    .filter((f) => !q || (f.title + ' ' + f.content + ' ' + (f.notes || '')).toLowerCase().includes(q))
    .sort((a, b) => (b.isRelated ? 1 : 0) - (a.isRelated ? 1 : 0) || (a.status === '未回收' ? -1 : 1));
});

const relatedForeshadowCount = computed(() => codexForeshadows.value.filter((f) => f.isRelated && f.status === '未回收').length);

const codexCharacters = computed(() => {
  const c = ch.value;
  const hay = c ? (c.outline || '') + '\n' + (c.summary || '') + '\n' + (c.content || '') : '';
  const q = codex.query.trim().toLowerCase();
  return store.characters
    .map((p) => {
      const mentioned = [p.name, p.alias].some((n) => n && String(n).trim().length >= 2 && hay.includes(String(n).trim()));
      return { ...p, mentioned };
    })
    .filter((p) => !q || (p.name + ' ' + (p.alias || '') + ' ' + (p.role || '') + ' ' + (p.camp || '') + ' ' + (p.personality || '')).toLowerCase().includes(q))
    .sort((a, b) => (b.mentioned ? 1 : 0) - (a.mentioned ? 1 : 0) || (a.status === '在场' ? -1 : 1));
});

const codexSettings = computed(() => {
  const q = codex.query.trim().toLowerCase();
  return store.settings.filter((s) => !q || (s.title + ' ' + (s.category || '') + ' ' + (s.content || '') + ' ' + (s.tags || '')).toLowerCase().includes(q));
});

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
  c.outline = snap.outline || '';
  c.summary = snap.summary;
  await flushNow();
  store.toast(`已撤回「${snap.label}」`);
}

/* ---------- 保存控制：仅手动保存（按钮 / ⌘S）或切换章节 / 页面 / 作品时自动保存 ---------- */
let savePromise = null;
const saving = ref(false);
const lastSaved = reactive({ id: null, content: '', title: '', outline: '', summary: '' });

function syncLastSaved(c) {
  if (!c || !c.id) {
    lastSaved.id = null;
    lastSaved.content = '';
    lastSaved.title = '';
    lastSaved.outline = '';
    lastSaved.summary = '';
    return;
  }
  lastSaved.id = c.id;
  lastSaved.content = c.content || '';
  lastSaved.title = c.title || '';
  lastSaved.outline = c.outline || '';
  lastSaved.summary = c.summary || '';
  store.saveLabel = '已保存';
}

function isDirty(c) {
  return (
    !!c &&
    (lastSaved.id !== c.id ||
      lastSaved.content !== (c.content || '') ||
      lastSaved.title !== (c.title || '') ||
      lastSaved.outline !== (c.outline || '') ||
      lastSaved.summary !== (c.summary || ''))
  );
}

const dirty = computed(() => isDirty(ch.value));

function markDirty() {
  store.saveLabel = isDirty(ch.value) ? '未保存（⌘S 保存）' : '已保存';
}

function flush() {
  if (savePromise) return savePromise;
  const c = ch.value;
  if (!c || !c.id) return Promise.resolve(true);
  savePromise = runSave(c).finally(() => {
    savePromise = null;
  });
  return savePromise;
}

async function runSave(c) {
  saving.value = true;
  store.saveLabel = '保存中…';
  try {
    let guard = 0;
    while (guard++ < 20) {
      const sent = { id: c.id, content: c.content || '', title: c.title || '', outline: c.outline || '', summary: c.summary || '' };
      const res = await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, {
        content: sent.content,
        title: sent.title || '新章节',
        outline: sent.outline,
        summary: sent.summary,
        baseUpdatedAt: c.updatedAt || '',
      });
      lastSaved.id = sent.id;
      lastSaved.content = sent.content;
      lastSaved.title = res.item.title;
      lastSaved.outline = sent.outline;
      lastSaved.summary = sent.summary;
      if (store.activeChapterId === c.id) {
        c.wordCount = res.item.wordCount;
        c.updatedAt = res.item.updatedAt;
        if (res.dailyLog) store.project.dailyLog = res.dailyLog;
      }
      if ((c.content || '') === sent.content && (c.title || '') === sent.title && (c.outline || '') === sent.outline && (c.summary || '') === sent.summary) break;
    }
    store.saveLabel = '已保存 ' + timeStr();
    return true;
  } catch (e) {
    store.saveLabel = '保存失败，请检查后端服务';
    store.toast('保存失败：' + e.message, 'err');
    return false;
  } finally {
    saving.value = false;
  }
}

async function flushNow() {
  if (savePromise) await savePromise;
  const c = ch.value;
  if (c && isDirty(c)) return await flush();
  return true;
}

async function manualSave() {
  const c = ch.value;
  if (!c || !c.id) return;
  if (!isDirty(c)) {
    store.saveLabel = '已保存';
    store.toast('已是最新，无需保存');
    return;
  }
  const ok = await flushNow();
  if (ok) store.toast('已保存');
}

/* ---------- 输入处理 ---------- */
function onBodyChange(v) {
  const c = ch.value;
  if (!c || v === (c.content || '')) return;
  const oldWc = countWords(c.content);
  c.content = v;
  const newWc = countWords(c.content);
  c.wordCount = newWc;
  // 本地即时反馈今日码字；服务端 PATCH 返回的 dailyLog 会覆盖为权威值
  const k = dateStr();
  const log = { ...(store.project.dailyLog || {}) };
  log[k] = Math.max(0, (Number(log[k]) || 0) + (newWc - oldWc));
  store.project.dailyLog = log;
  markDirty();
}

function onTitleInput(e) {
  const c = ch.value;
  if (!c) return;
  c.title = e.target.value;
  markDirty();
}

function onOutlineInput(e) {
  const c = ch.value;
  if (!c) return;
  c.outline = e.target.value;
  markDirty();
}

function onSummaryInput(e) {
  const c = ch.value;
  if (!c) return;
  c.summary = e.target.value;
  markDirty();
}

async function onStatusChange(e) {
  const c = ch.value;
  if (!c) return;
  const prev = c.status;
  const status = e.target.value;
  c.status = status;
  try {
    const res = await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, { status });
    if (res && res.item && res.item.updatedAt) c.updatedAt = res.item.updatedAt;
    store.saveLabel = isDirty(c) ? '未保存（⌘S 保存）' : '已保存 ' + timeStr();
    if (status === '定稿') {
      store.toast('已定稿，正在同步本章（人物库 / 时间线 / 摘要）…');
      syncChapter(true);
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
const styleWords = reactive({ chapterWords: 2000, targetWords: 2400, loadedPid: '' });
async function loadProjectStyleWords(force = false) {
  const pid = store.currentId;
  if (!pid || (!force && styleWords.loadedPid === pid)) return;
  try {
    const s = await api.get(`/projects/${pid}/style`);
    styleWords.chapterWords = Number(s.chapterWords) || 2000;
    styleWords.targetWords = Number(s.targetWords) || 2400;
    styleWords.loadedPid = pid;
    if (ai.task === 'fromSummary') ai.targetWords = styleWords.targetWords;
  } catch {
    /* ignore */
  }
}

const AI_TASKS = computed(() => {
  const minW = styleWords.chapterWords || 2000;
  const tgtW = styleWords.targetWords || 2400;
  const hiW = Math.max(tgtW + 400, Math.round((tgtW * 1.25) / 100) * 100);
  const fullPresets = [...new Set([minW, tgtW, hiW])].sort((a, b) => a - b);
  return [
    { k: 'fromSummary', label: '✦ 一键生成全文', hint: `自动按本书写作风格（目标 ${tgtW} 字 / 最低 ${minW} 字）与细纲生成分镜并写出完整章节`, words: tgtW, presets: fullPresets },
    { k: 'dramatize', label: '🔥 去AI精修', hint: '保留情节与数字，彻底清除 AI 咆哮体感叹号与套话、修正称呼现代词、救活对白与节奏', words: 0, presets: [] },
    { k: 'continue', label: '✦ 续写', hint: '承接当前正文继续往下演透下一幕大戏', words: 1200, presets: [1200, minW, tgtW].filter((v, i, arr) => arr.indexOf(v) === i).sort((a, b) => a - b) },
  ];
});
const ai = reactive({
  open: false,
  task: 'fromSummary',
  writeMode: 'twoPart',
  stylePreset: 'ming_craft',
  instruction: '',
  withLibrary: false,
  autoReview: true,
  loading: false,
  stageText: '',
  result: '',
  error: '',
  meta: '',
  targetWords: 2400,
  // 戏台排演参数与挂接脚本
  rehearseOpponent: '',
  rehearseConflict: '',
  rehearsalScript: '',
  // 长记忆自动召回状态
  memoryMeta: null,
  // 跨章事实互审
  crossAudit: null,
  crossAuditBusy: false,
  crossAuditExpanded: true,
  // 章节戏剧分镜脚本（默认折叠，点击「一键生成全文」时若为空将自动生成）
  plan: '',
  planLoading: false,
  planError: '',
  planCached: false,
  planExpanded: false,
  planChapterId: null,
  // 本章章节数据包预览抽屉（只读，GET /chapters/:cid/pack）
  packOpen: false,
  packLoading: false,
  packError: '',
  packData: null,
  packCollapsed: {},
  // 审稿门禁结果
  review: null,
  reviewExpanded: true,
  reviewBusy: false,
  showDiff: false,
  // 结构化事实快照（JSON Fact Sheet）
  snapExpanded: false,
  snapBusy: false,
  // 双维度体检：AI 味 + 阅读趣味度
  aiFlavor: null,
  aiFlavorBefore: null,
  aiFlavorExpanded: true,
  engagement: null,
  engagementBefore: null,
});
const aiResultDiffOps = computed(() => {
  if (!ai.result || !ch.value || !['fromSummary', 'polish', 'dramatize'].includes(ai.task)) return [];
  return diffParagraphs(ch.value.content || '', ai.result || '');
});
let planSeq = 0;
const aiSummaryBusy = ref(false);
const tlBusy = ref(false);

/* ---------- 新增人物（根据剧情 AI 生成，可编辑后写入人物库） ---------- */
const CHAR_KINDS = ['路人', '配角', '主角团'];
const charDlg = reactive({
  open: false,
  kind: '路人',
  roleNeed: '',
  loading: false,
  saving: false,
  writeInChapter: true,
  error: '',
  meta: '',
  f: { name: '', alias: '', role: '', camp: '', status: '在场', age: '', appearance: '', personality: '', relations: '', firstChapter: '', tags: '', notes: '' },
});

function openCharDlg() {
  if (!ch.value) return;
  const c = ch.value;
  charDlg.error = '';
  charDlg.meta = '';
  charDlg.roleNeed = '';
  charDlg.writeInChapter = true;
  charDlg.f = { name: '', alias: '', role: '', camp: '', status: '在场', age: '', appearance: '', personality: '', relations: '', firstChapter: c.title || '', tags: '', notes: '' };
  charDlg.open = true;
}

function closeCharDlg() {
  if (charDlg.loading || charDlg.saving) return;
  charDlg.open = false;
}

async function genCharacter() {
  const c = ch.value;
  if (!c || charDlg.loading) return;
  charDlg.loading = true;
  charDlg.error = '';
  charDlg.meta = '';
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/character`, {
      kind: charDlg.kind,
      roleNeed: charDlg.roleNeed.trim(),
      chapterId: c.id,
    });
    charDlg.f = { ...charDlg.f, ...(res.fields || {}) };
    if (!charDlg.f.firstChapter) charDlg.f.firstChapter = c.title || '';
    const u = res.usage || {};
    charDlg.meta = `模型 ${res.model || 'deepseek'} · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
  } catch (e) {
    charDlg.error = e.message || '生成失败';
  } finally {
    charDlg.loading = false;
  }
}

async function saveCharacter() {
  const c = ch.value;
  const name = String(charDlg.f.name || '').trim();
  if (!name) {
    store.toast('请先填人物姓名（可点「AI 生成」自动起名）', 'err');
    return;
  }
  if (!c || charDlg.saving) return;
  charDlg.saving = true;
  try {
    await flushNow();
    await api.post(`/projects/${store.currentId}/characters`, { ...charDlg.f, name });
    await store.reload('characters');

    let wrote = false;
    if (charDlg.writeInChapter) {
      try {
        const res = await api.post(`/projects/${store.currentId}/ai/character/entrance`, {
          chapterId: c.id,
          kind: charDlg.kind,
          character: { ...charDlg.f, name },
        });
        const text = String(res.text || '').trim();
        if (text) {
          pushUndo(c, `新增人物「${name}」出场`);
          const base = c.content.replace(/\s+$/, '');
          applyBodyContent(c, (base ? base + '\n\n' : '') + text);
          await flushNow();
          wrote = true;
        }
      } catch (err) {
        store.toast(`人物「${name}」已入库，但写入本章正文失败：${err.message}`, 'err');
      }
    }

    charDlg.open = false;
    if (wrote) store.toast(`已添加「${name}」到人物库，并在本章自然出场（可点「↶ 撤回」还原正文）`);
    else store.toast(`已添加人物「${name}」到人物库`);
  } catch (e) {
    store.toast('保存失败：' + e.message, 'err');
  } finally {
    charDlg.saving = false;
  }
}

const activeAiTask = computed(() => AI_TASKS.value.find((x) => x.k === ai.task) || AI_TASKS.value[0]);

function selectAiTask(k) {
  ai.task = k;
  const t = AI_TASKS.value.find((x) => x.k === k);
  ai.targetWords = t ? t.words : 0;
  ai.result = '';
  ai.error = '';
  ai.meta = '';
  ai.review = null;
  ai.aiFlavor = null;
  ai.aiFlavorBefore = null;
  ai.engagement = null;
  ai.engagementBefore = null;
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
      targetWords: ai.targetWords || styleWords.targetWords || 2400,
      instruction: force ? ai.instruction.trim() : '',
    });
    if (mySeq !== planSeq) return;
    ai.plan = res.plan || '';
    ai.planCached = !!res.cached;
    if (res.memoryMeta) ai.memoryMeta = res.memoryMeta;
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
    const res = await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, { writingPlan: val });
    if (res && res.item && res.item.updatedAt) c.updatedAt = res.item.updatedAt;
  } catch (e) {
    /* 静默失败，点击生成正文时还会把最新 writingPlan 一起提交 */
  }
}

function openAi() {
  if (!ch.value) return;
  loadProjectStyleWords(true);
  const c = ch.value;
  ai.result = '';
  ai.error = '';
  ai.meta = '';
  ai.stageText = '';
  ai.crossAudit = null;
  ai.planExpanded = false;
  // 默认直接定位到「一键生成全文」，打开即可一键出稿
  selectAiTask('fromSummary');
  if (ai.planChapterId !== c.id) {
    ai.plan = c.writingPlan || '';
    ai.planError = '';
    ai.planCached = !!c.writingPlan;
    ai.planChapterId = c.id;
    ai.rehearsalScript = '';
    ai.rehearseOpponent = '';
    ai.rehearseConflict = '';
    ai.memoryMeta = null;
  }
  ai.open = true;
}

function closeAi() {
  if (ai.loading) return;
  ai.packOpen = false;
  ai.open = false;
}

/* ---------- 本章章节数据包预览抽屉 ---------- */
async function openPack() {
  if (!ch.value) return;
  ai.packOpen = true;
  ai.packCollapsed = {};
  await loadPack();
}

async function loadPack() {
  const c = ch.value;
  if (!c) return;
  ai.packLoading = true;
  ai.packError = '';
  try {
    ai.packData = await api.get(`/projects/${store.currentId}/chapters/${c.id}/pack`);
  } catch (e) {
    ai.packData = null;
    ai.packError = e.message || '加载章节数据包失败';
  } finally {
    ai.packLoading = false;
  }
}

function closePack() {
  ai.packOpen = false;
}

function togglePackSec(key) {
  ai.packCollapsed[key] = !ai.packCollapsed[key];
}

function packAll(open) {
  const m = {};
  if (!open) for (const sec of (ai.packData && ai.packData.sections) || []) m[sec.key] = true;
  ai.packCollapsed = m;
}

async function copyPackText() {
  const text = ai.packData && ai.packData.text;
  if (!text) return;
  const ok = await copyText(text);
  store.toast(ok ? '已复制章节数据包全文' : '复制失败，请手动选择复制', ok ? 'ok' : 'err');
}

async function runAi(rehearseRefine = false) {
  const c = ch.value;
  if (!c || ai.loading || ai.planLoading) return;
  ai.loading = true;
  ai.stageText = '';
  ai.result = '';
  ai.error = '';
  ai.meta = '';
  ai.review = null;
  ai.aiFlavor = null;
  ai.aiFlavorBefore = null;
  ai.engagement = null;
  ai.engagementBefore = null;
  try {
    await flushNow();

    // 一键生成全文：若尚无分镜脚本，先自动生成脚本再无缝衔接写出整章
    if (ai.task === 'fromSummary' && !ai.plan.trim()) {
      ai.stageText = '① 正在按本书风格与细纲自动生成分镜脚本…';
      const planRes = await api.post(`/projects/${store.currentId}/ai/plan`, {
        chapterId: c.id,
        force: false,
        withLibrary: false,
        targetWords: ai.targetWords || styleWords.targetWords || 2400,
        instruction: ai.instruction.trim(),
      });
      ai.plan = planRes.plan || '';
      ai.planCached = !!planRes.cached;
      ai.planError = '';
      if (planRes.memoryMeta) ai.memoryMeta = planRes.memoryMeta;
      c.writingPlan = ai.plan;
    }

    ai.stageText =
      ai.task === 'fromSummary'
        ? (ai.autoReview ? '② 正在一气呵成生成全文并执行自动审稿修稿…' : '② 正在按分镜脚本生成整章正文…')
        : ai.task === 'dramatize'
        ? '正在深度去 AI 腔并重塑对白与节奏…'
        : '正在承接上文续写下一幕…';

    const res = await api.post(`/projects/${store.currentId}/ai/write`, {
      chapterId: c.id,
      task: ai.task,
      writeMode: ai.task === 'fromSummary' ? 'twoPart' : undefined,
      stylePreset: 'ming_craft',
      instruction: ai.instruction.trim(),
      writingPlan: ai.plan.trim(),
      targetWords: ai.targetWords || (ai.task === 'fromSummary' ? styleWords.targetWords || 2400 : 1200),
      withLibrary: false,
      autoReview: ai.autoReview,
    });
    if (ai.plan.trim()) c.writingPlan = ai.plan.trim();
    ai.result = res.content || '';
    ai.review = res.review || null;
    ai.aiFlavor = res.aiFlavor || null;
    ai.aiFlavorBefore = res.aiFlavorBefore || null;
    ai.engagement = res.engagement || null;
    ai.engagementBefore = res.engagementBefore || null;
    if (res.memoryMeta) ai.memoryMeta = res.memoryMeta;
    ai.reviewExpanded = !!(ai.review && (!ai.review.passed || ai.review.repaired));
    if (ai.result) ai.planExpanded = false;
    const u = res.usage || {};
    const gateTxt = ai.review && ai.review.score != null
      ? ` · 门禁 ${ai.review.score}分${ai.review.repaired ? '（已自动修稿）' : ai.review.passed ? '（通过）' : '（有待修项）'}`
      : '';
    const flavorTxt = ai.aiFlavor ? ` · 活人感 ${ai.aiFlavor.score}分` : '';
    const engTxt = ai.engagement ? ` · 趣味 ${ai.engagement.score}分` : '';
    ai.meta = `生成 ${fmtNum(countWords(ai.result))} 字${flavorTxt}${engTxt}${gateTxt} · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
    if (!ai.result) ai.error = 'AI 没有返回内容，请重试';
  } catch (e) {
    ai.error = e.message || '生成失败';
  } finally {
    ai.loading = false;
    ai.stageText = '';
  }
}

function writeWithRehearsal() {
  if (!ai.result.trim()) return;
  ai.rehearsalScript = ai.result.trim();
  ai.task = 'fromSummary';
  ai.targetWords = styleWords.targetWords || 2400;
  ai.instruction = '';
  store.toast('已挂接排演对手戏，正在融合火花生成完整章节…');
  runAi(false);
}

async function runCrossAudit() {
  const c = ch.value;
  if (!c || ai.crossAuditBusy || ai.loading) return;
  const target = (ai.result && !['check', 'free', 'rehearse'].includes(ai.task) ? ai.result : c.content || '').trim();
  if (!target) {
    store.toast('没有可互审的正文', 'err');
    return;
  }
  ai.crossAuditBusy = true;
  ai.error = '';
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/cross-audit`, {
      chapterId: c.id,
      content: target,
    });
    ai.crossAudit = res.audit || null;
    if (res.memoryMeta) ai.memoryMeta = res.memoryMeta;
    ai.crossAuditExpanded = true;
    if (ai.crossAudit && ai.crossAudit.passed) {
      store.toast(`跨章事实互审通过（${ai.crossAudit.score} 分，未见物品/认知/数字穿帮）`);
    } else if (ai.crossAudit) {
      store.toast(`跨章互审发现 ${(ai.crossAudit.conflicts || []).length} 处前后冲突（${ai.crossAudit.score} 分）`);
    }
  } catch (e) {
    ai.error = e.message || '跨章事实互审失败';
  } finally {
    ai.crossAuditBusy = false;
  }
}

async function runBodyReview(autoRepair = false) {
  const c = ch.value;
  if (!c || ai.reviewBusy || ai.loading) return;
  const target = (ai.result && ai.task !== 'check' && ai.task !== 'free' ? ai.result : c.content || '').trim();
  if (!target) {
    store.toast('没有可审校的正文', 'err');
    return;
  }
  ai.reviewBusy = true;
  ai.error = '';
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/review`, {
      chapterId: c.id,
      content: target,
      autoRepair,
    });
    ai.review = res.review || null;
    ai.reviewExpanded = true;
    if (res.aiFlavor) ai.aiFlavor = res.aiFlavor;
    if (res.engagement) ai.engagement = res.engagement;
    if (res.repaired && res.repairedContent) {
      ai.result = res.repairedContent;
      store.toast(`审稿门禁已完成外科修稿（原 ${ai.review.score} 分），请审阅后写入正文`);
    } else if (ai.review && ai.review.passed) {
      store.toast(`审稿门禁通过（逻辑 ${ai.review.score} / 活人感 ${ai.review.aiScore ?? '—'} / 趣味 ${ai.review.engagementScore ?? '—'}）`);
    } else if (ai.review) {
      store.toast(`审稿完成（${ai.review.score} 分）：发现 ${(ai.review.issues || []).length} 处待修`);
    }
  } catch (e) {
    ai.error = e.message || '审稿门禁失败';
  } finally {
    ai.reviewBusy = false;
  }
}

async function refreshSnapshot(force = false) {
  const c = ch.value;
  if (!c || ai.snapBusy) return;
  if (!(c.content || '').trim()) {
    store.toast('本章还没有正文，无法提取事实快照', 'err');
    return;
  }
  ai.snapBusy = true;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/snapshot`, { chapterId: c.id, force });
    c.stateSnapshot = res.stateSnapshot || null;
    ai.snapExpanded = true;
    store.toast(res.cached ? '事实快照已是最新' : '已提取本章结构化事实快照（供下一章硬约束承接）');
  } catch (e) {
    store.toast('快照提取失败：' + (e.message || '未知错误'), 'err');
  } finally {
    ai.snapBusy = false;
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
  store.toast('整章正文已写入，正在后台自动锁定本章记忆锚点（摘要 + 事实快照 + 人物时间线）…');
  // 写完即自动锁记忆，杜绝忘记同步导致长书失忆与剧情漂移
  syncChapter(true);
}

async function copyAi() {
  if (!ai.result) return;
  const ok = await copyText(ai.result);
  store.toast(ok ? '已复制 AI 结果' : '复制失败，请手动选择复制', ok ? 'ok' : 'err');
}

/* ---------- 边写边聊：实时讨论与手术刀改稿 ---------- */
const discussListEl = ref(null);
let discussAbortCtrl = null;
let discussTimer = null;

const discuss = reactive({
  open: false,
  wide: false,
  loading: false,
  sending: false,
  elapsedSec: 0,
  mode: 'auto', // 'auto' | 'chat' | 'edit'
  input: '',
  withLibrary: false,
  messages: [],
  error: '',
  meta: '',
  selection: '',
  liveSelection: '',
  loadedChapterId: null,
});

const DISCUSS_MODES = [
  { id: 'auto', label: '⚡ 智能', tip: '自动判断：提问给方案，要改直接出补丁或改稿' },
  { id: 'chat', label: '💬 仅讨论', tip: '只做诊断与方案推演，不输出大段改稿（响应更快）' },
  { id: 'edit', label: '✎ 直接改稿', tip: '直接输出可一键落地的手术刀局部补丁或修改稿' },
];

const DISCUSS_QUICK = [
  {
    label: '🩺 查称呼与逻辑',
    mode: 'chat',
    text: '对照全库人物关系、称呼铁律和上一章状态快照，逐条排查本章有没有亲属/主仆称呼错乱、配角上帝视角穿帮、钱账/时间/人数/物理常识硬伤或人物无脑降智，直接贴原句指出根因与改法。',
  },
  {
    label: '✂ 手术刀局部修',
    mode: 'edit',
    text: '不重写写得好的段落，专门找出本章称呼、逻辑衔接、POV 穿帮或生硬对白的毛病，用多处局部修改补丁精准修补，每处说明理由。',
  },
  {
    label: '🔥 诊AI味/枯燥',
    mode: 'chat',
    text: '别客气，结合体检报告和主编眼光指出本章哪里有 AI 腔（套话、碎片回车、车轱辘复读、文艺金句结尾）以及哪里读着发平发干，给具体改活方案。',
  },
  {
    label: '🎭 改活对白张力',
    mode: 'edit',
    text: '把当前选段或本章里平淡、捧哏式的对话彻底改活：给配角加上私心、潜台词和小动作，压缩废话，直接输出修改稿或局部补丁。',
  },
  {
    label: '🎯 强钩子与爽感',
    mode: 'edit',
    text: '强化当前内容的冲突节奏与章末活钩子：把平淡叙述或总结收尾改成具体动作、烟火器物细节与带拉扯感的异变，直接输出修改稿。',
  },
  {
    label: '🧭 推演下步剧情',
    mode: 'chat',
    text: '结合本章细纲、全库伏笔和下一章预告，推演接下来怎么推进更有冲突张力和翻页欲，给 2—3 套差异化方案并比较利弊。',
  },
];

const EDIT_MODE_LABEL = {
  patches: '✂ 手术刀局部修改',
  replace_selection: '精准替换选段',
  replace_all: '整章修改稿',
  append: '续写追加段落',
  summary: '修改本章摘要',
};

function hydrateMsg(m) {
  const rawPatches = Array.isArray(m.patches) ? m.patches : [];
  const patchItems = rawPatches.map((p) => ({
    find: String(p.find || ''),
    replace: String(p.replace || ''),
    draftReplace: String(p.replace || ''),
    reason: String(p.reason || ''),
    applied: !!p.applied,
    checked: !p.applied,
    editing: false,
  }));
  const defaultTab = m.editMode === 'replace_all' || m.editMode === 'replace_selection' ? 'diff' : 'edit';
  return {
    ...m,
    draftText: m.editText || '',
    patchItems,
    viewTab: defaultTab,
  };
}

function stopDiscussTimer() {
  if (discussTimer) {
    clearInterval(discussTimer);
    discussTimer = null;
  }
}

function stopDiscuss() {
  if (discussAbortCtrl) {
    discussAbortCtrl.abort();
    discussAbortCtrl = null;
  }
  stopDiscussTimer();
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
    codex.open = false;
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
    syncLastSaved(ch.value);
    stopDiscuss();
    discuss.sending = false;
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
  },
  { immediate: true }
);

function onEditorSelect() {
  let picked = '';
  try {
    const editor = mdEditorRef.value;
    if (editor && typeof editor.getSelectedText === 'function') {
      picked = editor.getSelectedText() || '';
    }
  } catch (err) {
    picked = '';
  }
  picked = String(picked).trim();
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
  for (let i = msgIndex - 1; i >= 0; i--) {
    const m = discuss.messages[i];
    if (m.role === 'user') return m.selection || '';
  }
  return '';
}

function findUserPromptForMsg(msgIndex) {
  for (let i = msgIndex - 1; i >= 0; i--) {
    const m = discuss.messages[i];
    if (m.role === 'user') return m;
  }
  return null;
}

function canReplaceSelection(msgIndex) {
  const c = ch.value;
  if (!c) return false;
  const sel = findSelectionForMsg(msgIndex) || discuss.selection || discuss.liveSelection;
  return !!(sel && c.content && findFuzzyRange(c.content, sel));
}

function isPatchMatched(p) {
  const c = ch.value;
  if (!c || !p || !p.find) return false;
  return !!findFuzzyRange(c.content || '', p.find);
}

function countMatchedPatches(m) {
  if (!m || !Array.isArray(m.patchItems)) return 0;
  return m.patchItems.filter((p) => p.applied || isPatchMatched(p)).length;
}

function countCheckedPatches(m) {
  if (!m || !Array.isArray(m.patchItems)) return 0;
  return m.patchItems.filter((p) => p.checked && !p.applied && isPatchMatched(p)).length;
}

function toggleAllPatches(m) {
  if (!m || !Array.isArray(m.patchItems)) return;
  const eligible = m.patchItems.filter((p) => !p.applied && isPatchMatched(p));
  const allChecked = eligible.length > 0 && eligible.every((p) => p.checked);
  for (const p of eligible) p.checked = !allChecked;
}

/* 单块改稿的智能折叠 Diff（只突出改动段落，长未改动区间折叠为“略过 N 段”） */
function buildCompactDiff(m, msgIndex) {
  const c = ch.value;
  if (!c || !m) return [];
  const orig =
    m.editMode === 'replace_selection'
      ? findSelectionForMsg(msgIndex) || discuss.selection || discuss.liveSelection || ''
      : m.editMode === 'summary'
        ? c.summary || ''
        : c.content || '';
  const ops = diffParagraphs(orig, m.draftText || '');
  const out = [];
  let eqBuf = [];
  const flushEq = () => {
    if (!eqBuf.length) return;
    if (eqBuf.length <= 2) {
      for (const item of eqBuf) out.push(item);
    } else {
      out.push(eqBuf[0]);
      out.push({ type: 'fold', count: eqBuf.length - 2 });
      out.push(eqBuf[eqBuf.length - 1]);
    }
    eqBuf = [];
  };
  for (const op of ops) {
    if (op.type === 'eq') {
      eqBuf.push(op);
    } else {
      flushEq();
      out.push(op);
    }
  }
  flushEq();
  return out;
}

function diffWordDelta(m, msgIndex) {
  const c = ch.value;
  if (!c || !m) return 0;
  if (m.editMode === 'append') return countWords(m.draftText || '');
  const orig =
    m.editMode === 'replace_selection'
      ? findSelectionForMsg(msgIndex) || discuss.selection || discuss.liveSelection || ''
      : m.editMode === 'summary'
        ? c.summary || ''
        : c.content || '';
  return countWords(m.draftText || '') - countWords(orig);
}

async function sendDiscuss(presetText = '', opts = {}) {
  const c = ch.value;
  if (!c || discuss.sending) return;
  const text = String(presetText || discuss.input || '').trim();
  if (!text) return;

  const chosenMode = opts.mode || discuss.mode || 'auto';
  const quoted = opts.selection !== undefined ? opts.selection : discuss.selection || '';

  discuss.sending = true;
  discuss.elapsedSec = 0;
  discuss.error = '';
  if (!presetText) discuss.input = '';
  if (opts.selection === undefined) discuss.selection = '';

  const tempUser = { id: 'tmp_' + Date.now(), role: 'user', content: text, selection: quoted, intent: chosenMode, pending: true };
  discuss.messages.push(tempUser);
  scrollDiscussBottom();

  discussAbortCtrl = new AbortController();
  const startedAt = Date.now();
  stopDiscussTimer();
  discussTimer = setInterval(() => {
    discuss.elapsedSec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
  }, 500);

  try {
    await flushNow();
    const res = await api.post(
      `/projects/${store.currentId}/ai/discuss`,
      {
        chapterId: c.id,
        message: text,
        selection: quoted,
        mode: chosenMode,
        withLibrary: discuss.withLibrary,
      },
      { signal: discussAbortCtrl.signal }
    );
    const idx = discuss.messages.indexOf(tempUser);
    if (idx >= 0) discuss.messages.splice(idx, 1, hydrateMsg(res.userMsg), hydrateMsg(res.assistantMsg));
    else discuss.messages.push(hydrateMsg(res.userMsg), hydrateMsg(res.assistantMsg));
    const u = res.usage || {};
    const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
    discuss.meta = `耗时 ${secs}s · 全库 ${fmtNum(res.contextWords || 0)} 字 · ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tok`;
    scrollDiscussBottom();
  } catch (e) {
    const idx = discuss.messages.indexOf(tempUser);
    if (idx >= 0) discuss.messages.splice(idx, 1);
    if (!presetText) discuss.input = text;
    if (quoted && opts.selection === undefined) discuss.selection = quoted;
    if (e && e.name === 'AbortError') {
      store.toast('已停止本次生成');
    } else {
      discuss.error = e.message || '发送失败';
    }
  } finally {
    discussAbortCtrl = null;
    stopDiscussTimer();
    discuss.sending = false;
  }
}

function sendQuickDiscuss(q) {
  if (!q || discuss.sending) return;
  discuss.mode = q.mode || 'auto';
  sendDiscuss(q.text, { mode: q.mode || 'auto' });
}

function retryDiscussTurn(msgIndex) {
  if (discuss.sending) return;
  const userMsg = findUserPromptForMsg(msgIndex);
  if (!userMsg || !userMsg.content) return;
  sendDiscuss(userMsg.content, {
    mode: userMsg.intent || discuss.mode || 'auto',
    selection: userMsg.selection || '',
  });
}

async function deleteDiscussTurn(m) {
  const c = ch.value;
  if (!c || !m || !m.id || String(m.id).startsWith('tmp_') || discuss.sending) return;
  try {
    const res = await api.del(`/projects/${store.currentId}/chapters/${c.id}/discussions/${m.id}?pair=1`);
    const removed = new Set(res.removedIds || [m.id]);
    discuss.messages = discuss.messages.filter((x) => !removed.has(x.id));
    store.toast('已删除该轮讨论，避免污染后续上下文');
  } catch (e) {
    store.toast('删除失败：' + e.message, 'err');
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

async function applyDiscussPatches(msg, onlyIndex = -1) {
  const c = ch.value;
  if (!c || !msg || !Array.isArray(msg.patchItems)) return;

  const indices =
    onlyIndex >= 0
      ? [onlyIndex]
      : msg.patchItems.map((p, i) => (p.checked && !p.applied ? i : -1)).filter((i) => i >= 0);

  if (!indices.length) {
    store.toast('请先勾选至少一处可定位的修改项', 'err');
    return;
  }

  let nextContent = c.content || '';
  const appliedIndices = [];
  const missed = [];

  for (const idx of indices) {
    const item = msg.patchItems[idx];
    if (!item) continue;
    const replaced = replaceFuzzy(nextContent, item.find, item.draftReplace);
    if (replaced !== null) {
      nextContent = replaced;
      appliedIndices.push(idx);
    } else {
      missed.push(idx + 1);
    }
  }

  if (!appliedIndices.length) {
    store.toast('未能在正文中定位所选原句（可能已被手动改动），请复制手动替换', 'err');
    return;
  }

  pushUndo(c, `讨论改稿 · 局部精修 ${appliedIndices.length} 处`);
  applyBodyContent(c, nextContent);
  await flushNow();

  for (const idx of appliedIndices) {
    msg.patchItems[idx].applied = true;
    msg.patchItems[idx].checked = false;
    msg.patchItems[idx].editing = false;
  }
  if (msg.patchItems.every((p) => p.applied)) {
    msg.applied = true;
  }
  if (msg.id && !String(msg.id).startsWith('tmp_')) {
    api
      .patch(`/projects/${store.currentId}/chapters/${c.id}/discussions/${msg.id}`, {
        appliedPatchIndices: appliedIndices,
        applied: msg.applied,
      })
      .catch(() => {});
  }

  const tip = missed.length
    ? `已精准应用 ${appliedIndices.length} 处修改（第 ${missed.join('、')} 处未定位跳过，可点「↶ 撤回」还原）`
    : `已精准应用 ${appliedIndices.length} 处局部修改并保存（可点「↶ 撤回」还原）`;
  store.toast(tip, missed.length ? 'err' : 'ok');
}

async function applyDiscussEdit(msg, msgIndex, mode) {
  const c = ch.value;
  if (!c) return;
  const text = String(msg.draftText ?? msg.editText ?? '').trim();
  if (!text) return;

  if (mode === 'replace_selection') {
    const orig = findSelectionForMsg(msgIndex) || discuss.selection || discuss.liveSelection;
    const replaced = orig ? replaceFuzzy(c.content || '', orig, text) : null;
    if (replaced === null) {
      store.toast('未在正文中找到原选中片段（可能已被手动改过），请使用「替换正文」或复制手动粘贴', 'err');
      return;
    }
    pushUndo(c, '讨论改稿 · 替换选段');
    applyBodyContent(c, replaced);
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

function askToWritePatches() {
  sendDiscuss('请按你刚才的讨论诊断方案，用多处局部修改补丁（不破坏好段落）直接给出可一键应用的精准修改。', { mode: 'edit' });
}

function askToWriteEdit() {
  sendDiscuss('请按你刚才的讨论方案，直接写出可直接应用到正文的完整修改稿。', { mode: 'edit' });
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

/* ---------- 底部防漂移记忆面板（细纲 / 写后记忆与可编辑事实快照 / 全书记忆健康与10章里程碑） ---------- */
const memDock = reactive({
  tab: 'outline', // 'outline' | 'memory' | 'health'
  collapsed: false,
  snapSaving: false,
  backfillBusy: false,
  backfillProgress: '',
  compressBusy: false,
});

const memHealth = computed(() => {
  const chs = store.chapters || [];
  const written = chs.filter((c) => countWords(c.content || '') >= 300);
  const withSum = written.filter((c) => String(c.summary || '').trim());
  const withSnap = written.filter((c) => c.stateSnapshot && typeof c.stateSnapshot === 'object');
  const missing = written.filter((c) => !String(c.summary || '').trim() || !(c.stateSnapshot && typeof c.stateSnapshot === 'object'));
  const milestones = (store.memory || []).filter((m) => String(m.tags || '').includes('阶段压缩') || /^阶段里程碑/.test(String(m.title || '')));
  const expectedMilestones = Math.floor(written.length / 10);
  return {
    writtenCount: written.length,
    sumCount: withSum.length,
    snapCount: withSnap.length,
    missing,
    milestonesCount: milestones.length,
    expectedMilestones,
    needMilestone: expectedMilestones > milestones.length,
  };
});

const snapForm = reactive({
  time: '',
  location: '',
  cashOnHand: '',
  summaryDelta: '',
  keyItems: '',
  debts: '',
  openCommitments: '',
});

watch(
  () => [ch.value && ch.value.id, ch.value && ch.value.stateSnapshot],
  () => {
    const s = (ch.value && ch.value.stateSnapshot && typeof ch.value.stateSnapshot === 'object') ? ch.value.stateSnapshot : {};
    snapForm.time = s.time || '';
    snapForm.location = s.location || '';
    snapForm.cashOnHand = s.cashOnHand || '';
    snapForm.summaryDelta = s.summaryDelta || '';
    snapForm.keyItems = Array.isArray(s.keyItems) ? s.keyItems.join('；') : '';
    snapForm.debts = Array.isArray(s.debts) ? s.debts.join('；') : '';
    snapForm.openCommitments = Array.isArray(s.openCommitments) ? s.openCommitments.join('；') : '';
  },
  { immediate: true, deep: true }
);

const splitSemi = (v) => String(v || '').split(/[；;\n]+/).map((x) => x.trim()).filter(Boolean);

async function saveSnapEdits() {
  const c = ch.value;
  if (!c || !store.currentId || memDock.snapSaving) return;
  const prev = (c.stateSnapshot && typeof c.stateSnapshot === 'object') ? c.stateSnapshot : {};
  const next = {
    ...prev,
    time: snapForm.time.trim(),
    location: snapForm.location.trim(),
    cashOnHand: snapForm.cashOnHand.trim(),
    summaryDelta: snapForm.summaryDelta.trim(),
    keyItems: splitSemi(snapForm.keyItems),
    debts: splitSemi(snapForm.debts),
    openCommitments: splitSemi(snapForm.openCommitments),
  };
  const hasAny = next.time || next.location || next.cashOnHand || next.summaryDelta || next.keyItems.length || next.debts.length || next.openCommitments.length || (Array.isArray(next.characters) && next.characters.length);
  if (!hasAny) return;
  memDock.snapSaving = true;
  try {
    const res = await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, { stateSnapshot: next });
    if (res && res.item && res.item.updatedAt) c.updatedAt = res.item.updatedAt;
    c.stateSnapshot = next;
  } catch (e) {
    store.toast('保存事实快照失败：' + (e.message || '未知错误'), 'err');
  } finally {
    memDock.snapSaving = false;
  }
}

async function backfillMissingMemory() {
  if (!store.currentId || memDock.backfillBusy || tlBusy.value) return;
  const list = memHealth.value.missing.slice(0, 5);
  if (!list.length) {
    store.toast('所有已写章节的摘要与事实快照均已齐全');
    return;
  }
  memDock.backfillBusy = true;
  let done = 0;
  try {
    await flushNow();
    for (const target of list) {
      memDock.backfillProgress = `正在锁记忆 (${done + 1}/${list.length})：${target.title}`;
      const res = await api.post(`/projects/${store.currentId}/ai/chapter-sync`, { chapterId: target.id, force: true });
      if (res.summaryUpdated && res.summary) target.summary = res.summary;
      if (res.stateSnapshot) target.stateSnapshot = res.stateSnapshot;
      done++;
    }
    await Promise.all([store.reload('characters'), store.reload('timeline'), store.reload('memory')]);
    store.toast(`已补齐 ${done} 章的摘要、事实快照与人物/时间线记忆`);
  } catch (e) {
    store.toast(`补齐中断（已完成 ${done} 章）：` + (e.message || '未知错误'), 'err');
  } finally {
    memDock.backfillBusy = false;
    memDock.backfillProgress = '';
  }
}

async function compressMilestones() {
  if (!store.currentId || memDock.compressBusy) return;
  memDock.compressBusy = true;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/memory-compress`, { batchSize: 10, force: false });
    await store.reload('memory');
    const n = (res.created && res.created.length) || 0;
    store.toast(n ? `已压缩生成 ${n} 条 10 章阶段里程碑记忆，长书回溯防失忆已激活` : '当前阶段里程碑均已是最新');
  } catch (e) {
    store.toast(e.message || '阶段里程碑压缩失败', 'err');
  } finally {
    memDock.compressBusy = false;
  }
}

/* ---------- 章节统一同步（写完一章后：人物库 / 时间线 / 摘要 / 事实快照 / 大纲影响 一次同步） ---------- */
async function syncChapter(auto = false) {
  const c = ch.value;
  if (!c || tlBusy.value) return;
  if (!(c.content || '').trim() && !(c.outline || '').trim() && !(c.summary || '').trim()) {
    if (!auto) store.toast('本章还没有正文或摘要，无法同步', 'err');
    return;
  }
  tlBusy.value = true;
  try {
    await flushNow();
    const res = await api.post(`/projects/${store.currentId}/ai/chapter-sync`, { chapterId: c.id });
    if (res.skipped) {
      if (!auto) store.toast('本章内容未变化，人物 / 时间线 / 摘要均已是同步状态');
      return;
    }
    // 刷新受影响的集合（人物、时间线、记忆）；摘要后端已写库，本地同步显示即可
    const needChars = (res.newCharacters && res.newCharacters.length) || (res.characterUpdates && res.characterUpdates.length);
    await Promise.all([
      needChars ? store.reload('characters') : Promise.resolve(),
      store.reload('timeline'),
      res.memory ? store.reload('memory') : Promise.resolve(),
    ]);
    if (res.summaryUpdated) c.summary = res.summary;
    if (res.stateSnapshot) c.stateSnapshot = res.stateSnapshot;
    const parts = [];
    if (res.newCharacters && res.newCharacters.length) parts.push(`新增人物 ${res.newCharacters.length} 人（${res.newCharacters.join('、')}）`);
    if (res.characterUpdates && res.characterUpdates.length) parts.push(`人物状态更新 ${res.characterUpdates.length} 人`);
    if (res.timeline && res.timeline.created) parts.push(`时间线 ${res.timeline.created} 条`);
    if (res.summaryUpdated) parts.push('本章摘要已更新');
    if (res.stateSnapshot) parts.push('事实快照已更新');
    if (res.memory) parts.push('大纲影响已记入记忆');
    store.toast(parts.length ? `已同步本章：${parts.join('；')}` : '本章暂无可同步的新增内容');
  } catch (e) {
    store.toast('章节同步失败：' + (e.message || '未知错误'), 'err');
  } finally {
    tlBusy.value = false;
  }
}

/* ---------- 生命周期 ---------- */
function onKeydown(e) {
  if (e.key === 'Escape' && rev.open) {
    rev.open = false;
    return;
  }
  if (e.key === 'Escape' && ai.packOpen) {
    ai.packOpen = false;
    return;
  }
  if (e.key === 'Escape' && ai.open) {
    closeAi();
    return;
  }
  if (e.key === 'Escape' && charDlg.open) {
    closeCharDlg();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 's') {
    e.preventDefault();
    manualSave();
  }
}
function onBeforeUnload() {
  const c = ch.value;
  if (c && isDirty(c)) flush();
}

onMounted(() => {
  store.flushHook = flushNow;
  loadProjectStyleWords(true);
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('beforeunload', onBeforeUnload);
});
watch(
  () => store.currentId,
  () => {
    loadProjectStyleWords(true);
  }
);
onBeforeUnmount(() => {
  stopDiscuss();
  if (store.flushHook === flushNow) store.flushHook = null;
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('beforeunload', onBeforeUnload);
});
onBeforeRouteLeave(async () => {
  store.focus = false;
  ai.open = false;
  await flushNow();
});

const dotClass = (s) => ({ 大纲: 'st-outline', 草稿: 'st-draft', 修订: 'st-revise', 定稿: 'st-done' }[s] || 'st-draft');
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
            <option v-for="s in ['大纲', '草稿', '修订', '定稿']" :key="s" :value="s">{{ s }}</option>
          </select>
          <button
            class="btn btn-sm"
            :class="{ 'btn-neon': dirty }"
            :disabled="saving"
            title="保存当前章节（⌘/Ctrl+S）"
            @click="manualSave"
          >
            {{ saving ? '保存中…' : dirty ? '● 保存' : '保存' }}
          </button>
          <button v-if="canUndo" class="btn btn-sm btn-undo" title="撤回上一次 AI 对正文或摘要的修改" @click="undoLastAiEdit">
            ↶ 撤回
          </button>
          <button class="btn btn-sm" @click="store.openModal('chapter', ch)">章节设置</button>
          <button class="btn btn-sm" title="查看本章历史快照、逐段 Diff 对比与一键回滚" @click="openRevisions">◷ 版本</button>
          <button class="btn btn-sm btn-char" title="根据当前剧情 AI 生成一个路人/配角/主角团人物，合理不突兀，保存进人物库" @click="openCharDlg">＋ 人物</button>
          <button class="btn btn-sm btn-ai" title="串联全库资料：续写 / 写初稿 / 润色 / 一致性检查" @click="openAi">✦ AI 助手</button>
          <button
            class="btn btn-sm btn-discuss"
            :class="{ active: codex.open }"
            title="不离开编辑器随时速查：伏笔雷达 / 人物卡 / 世界观 / 上章结尾与事实快照"
            @click="toggleCodex"
          >
            📎 速查<span v-if="relatedForeshadowCount" class="btn-badge">{{ relatedForeshadowCount }}</span>
          </button>
          <button
            class="btn btn-sm btn-discuss"
            :class="{ active: discuss.open }"
            title="边写边和 AI 讨论剧情、查设定、随时一键修改正文"
            @click="toggleDiscuss"
          >
            💬 讨论改稿<span v-if="discuss.messages.length" class="btn-badge">{{ discuss.messages.length }}</span>
          </button>
          <button class="btn btn-sm" :disabled="tlBusy" title="写完本章后一键同步：AI 分析本章正文，自动把新人物写入人物库（含死亡/离场状态变化）、提取故事事件写时间线、更新本章摘要，并记下对大纲的影响" @click="syncChapter(false)">
            {{ tlBusy ? '同步中…' : '⟳ 同步本章' }}
          </button>
          <button class="btn btn-sm btn-pink" @click="goContext">⚡ 上下文包</button>
          <button class="btn btn-sm" title="隐藏侧栏进入专注写作" @click="store.focus = !store.focus">◎ 专注</button>
        </div>

        <div class="chapter-body-md" @mouseup="onEditorSelect" @keyup="onEditorSelect">
          <MdEditor
            ref="mdEditorRef"
            editorId="chapter-body-editor"
            :modelValue="ch.content"
            theme="dark"
            :preview="false"
            :toolbars="mdToolbars"
            :footers="[]"
            :placeholder="mdEditorPlaceholder"
            @onChange="onBodyChange"
            @onFocus="onEditorSelect"
            @onBlur="onEditorSelect"
          />
        </div>

        <!-- 防漂移记忆锚点面板（细纲 / 写后记忆与可编辑事实快照 / 全书记忆健康） -->
        <div class="mem-dock" :class="{ collapsed: memDock.collapsed }">
          <div class="mem-dock-bar">
            <div class="mem-dock-tabs">
              <button class="md-tab" :class="{ active: memDock.tab === 'outline' && !memDock.collapsed }" @click="memDock.tab = 'outline'; memDock.collapsed = false">
                📝 写前细纲
              </button>
              <button class="md-tab" :class="{ active: memDock.tab === 'memory' && !memDock.collapsed }" @click="memDock.tab = 'memory'; memDock.collapsed = false">
                🧠 写后记忆与快照
              </button>
              <button class="md-tab" :class="{ active: memDock.tab === 'health' && !memDock.collapsed }" @click="memDock.tab = 'health'; memDock.collapsed = false">
                🛡 防漂移总览
                <span v-if="memHealth.missing.length || memHealth.needMilestone" class="md-dot-warn"></span>
              </button>
            </div>

            <div class="mem-dock-status">
              <span class="md-pill" :class="(ch.outline || '').trim() ? 'ok' : 'warn'">
                细纲 {{ (ch.outline || '').trim() ? '✓' : '缺' }}
              </span>
              <span class="md-pill" :class="(ch.summary || '').trim() ? 'ok' : (ch.content || '').trim() ? 'warn' : ''">
                摘要 {{ (ch.summary || '').trim() ? '✓' : '未提' }}
              </span>
              <span class="md-pill" :class="ch.stateSnapshot ? 'ok' : (ch.content || '').trim() ? 'warn' : ''">
                快照 {{ ch.stateSnapshot ? '✓' : '未锁' }}
              </span>
              <span
                v-if="memHealth.missing.length"
                class="md-pill warn clickable"
                title="点击查看缺失记忆的章节并一键补齐，避免长书遗忘"
                @click="memDock.tab = 'health'; memDock.collapsed = false"
              >
                ⚠ {{ memHealth.missing.length }} 章未锁记忆
              </span>
            </div>

            <div class="mem-dock-actions">
              <button
                class="btn btn-sm btn-neon"
                :disabled="tlBusy || !(ch.content || '').trim()"
                title="一次完成：提炼写后摘要 + 提取结构化事实快照（银钱/地点/物件/债务/人物已知信息）+ 同步人物库与时间线"
                @click="syncChapter(false)"
              >
                {{ tlBusy ? '锁记忆中…' : '✦ 一键锁记忆' }}
              </button>
              <button class="btn btn-sm" @click="memDock.collapsed = !memDock.collapsed">
                {{ memDock.collapsed ? '▸ 展开' : '▾ 收起' }}
              </button>
            </div>
          </div>

          <div v-if="!memDock.collapsed" class="mem-dock-body">
            <!-- Tab 1: 写前细纲 -->
            <div v-if="memDock.tab === 'outline'" class="md-pane">
              <textarea
                class="chapter-summary md-ta"
                rows="3"
                placeholder="写前蓝图：本章必须演完的场景、核心冲突、爽点数字与章末钩子（进入写作包驱动 AI 生成，写完勿覆盖）"
                :value="ch.outline || ''"
                @input="onOutlineInput"
              ></textarea>
            </div>

            <!-- Tab 2: 写后摘要 + 可编辑结构化事实快照（防假记忆传给后续章节） -->
            <div v-else-if="memDock.tab === 'memory'" class="md-pane md-mem-split">
              <div class="md-col">
                <div class="md-col-head">
                  <span>写后摘要 · summary（近景/中程记忆脉络）</span>
                  <button class="link-btn" :disabled="aiSummaryBusy || !(ch.content || '').trim()" @click="aiSummarize">
                    {{ aiSummaryBusy ? '提炼中…' : '↻ 仅提炼摘要' }}
                  </button>
                </div>
                <textarea
                  class="chapter-summary md-ta"
                  rows="4"
                  placeholder="点右上角「✦ 一键锁记忆」自动生成本章写后摘要与下方硬事实快照…"
                  :value="ch.summary || ''"
                  @input="onSummaryInput"
                ></textarea>
              </div>
              <div class="md-col">
                <div class="md-col-head">
                  <span>硬事实快照 · Fact Sheet（传给下一章的硬约束，可直接手动纠错）</span>
                  <span v-if="memDock.snapSaving" class="hint">保存中…</span>
                  <button v-else class="link-btn" :disabled="ai.snapBusy || !(ch.content || '').trim()" @click="refreshSnapshot(true)">
                    {{ ai.snapBusy ? '提取中…' : ch.stateSnapshot ? '↻ 重提快照' : '✦ 提取快照' }}
                  </button>
                </div>
                <div class="md-snap-form">
                  <label><span>季节/时点</span><input v-model="snapForm.time" placeholder="如：某年春 · 午后" @blur="saveSnapEdits" /></label>
                  <label><span>结束地点</span><input v-model="snapForm.location" placeholder="本章结束时主角所在位置" @blur="saveSnapEdits" /></label>
                  <label><span>手头钱粮</span><input v-model="snapForm.cashOnHand" placeholder="按本书货币口径记录当前钱粮/银两" @blur="saveSnapEdits" /></label>
                  <label><span>局面变化</span><input v-model="snapForm.summaryDelta" placeholder="一句话概括本章结束后局势变化" @blur="saveSnapEdits" /></label>
                  <label class="full"><span>关键物件（分号隔开）</span><input v-model="snapForm.keyItems" placeholder="重要契据、信物、兵器或物资，用分号隔开" @blur="saveSnapEdits" /></label>
                  <label class="full"><span>未结债务/约定（分号隔开）</span><input v-model="snapForm.openCommitments" placeholder="未兑现的约定、期限或隐患，用分号隔开" @blur="saveSnapEdits" /></label>
                </div>
                <div v-if="ch.stateSnapshot && ch.stateSnapshot.characters && ch.stateSnapshot.characters.length" class="md-char-tags">
                  <span v-for="(sc, si) in ch.stateSnapshot.characters.slice(0, 6)" :key="si" class="md-char-chip" :title="`${sc.location || ''}｜伤病:${sc.injuries || '无'}｜已知:${sc.knows || '—'}`">
                    {{ sc.name }}·{{ sc.status || '在场' }}<template v-if="sc.knows">（知：{{ truncate(sc.knows, 14) }}）</template>
                  </span>
                </div>
              </div>
            </div>

            <!-- Tab 3: 防漂移总览（缺失记忆一键补齐 + 10章里程碑压缩） -->
            <div v-else class="md-pane md-health-pane">
              <div class="md-health-stats">
                <div class="md-stat"><b>{{ memHealth.writtenCount }}</b><span>已写正文(章)</span></div>
                <div class="md-stat"><b>{{ memHealth.sumCount }}/{{ memHealth.writtenCount }}</b><span>摘要已锁</span></div>
                <div class="md-stat"><b>{{ memHealth.snapCount }}/{{ memHealth.writtenCount }}</b><span>事实快照已锁</span></div>
                <div class="md-stat"><b>{{ memHealth.milestonesCount }}/{{ memHealth.expectedMilestones }}</b><span>10章阶段里程碑</span></div>
                <div class="md-health-btns">
                  <button
                    class="btn btn-sm btn-neon"
                    :disabled="memDock.backfillBusy || tlBusy || !memHealth.missing.length"
                    title="每次批量补齐最多 5 章缺失的摘要、事实快照与人物/时间线同步"
                    @click="backfillMissingMemory"
                  >
                    {{ memDock.backfillBusy ? (memDock.backfillProgress || '补齐中…') : `✦ 一键补齐缺失记忆（${Math.min(5, memHealth.missing.length)}章）` }}
                  </button>
                  <button
                    class="btn btn-sm btn-ai"
                    :disabled="memDock.compressBusy || memHealth.writtenCount < 10"
                    title="每满 10 章压缩一条高密度阶段里程碑记忆，让第 100、300 章依然清晰记得早期大事"
                    @click="compressMilestones"
                  >
                    {{ memDock.compressBusy ? '压缩中…' : '📦 压缩 10 章里程碑' }}
                  </button>
                </div>
              </div>
              <div v-if="memHealth.missing.length" class="md-missing-row">
                <span class="hint">待锁记忆章节（点击跳转）：</span>
                <button
                  v-for="mc in memHealth.missing.slice(0, 10)"
                  :key="mc.id"
                  class="md-miss-chip"
                  @click="selectChapter(mc.id); memDock.tab = 'memory'"
                >
                  {{ mc.title }}
                </button>
                <span v-if="memHealth.missing.length > 10" class="hint">等共 {{ memHealth.missing.length }} 章</span>
              </div>
              <div v-else class="hint" style="color: var(--green)">
                ✓ 所有已写章节的摘要与结构化事实快照均已锁定，三层长记忆链条完整无断层。
              </div>
            </div>
          </div>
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

      <!-- 右侧：设定速查 & 伏笔雷达（Codex 抽屉） -->
      <aside v-if="codex.open" class="discuss-rail codex-rail panel">
        <div class="discuss-head">
          <div class="discuss-title">
            <span>📎 设定速查 · 伏笔雷达</span>
            <small>边写边查，不离开编辑器</small>
          </div>
          <button class="icon-btn" title="收起速查栏" @click="codex.open = false">✕</button>
        </div>

        <div class="codex-tabs">
          <button :class="{ active: codex.tab === 'foreshadow' }" @click="codex.tab = 'foreshadow'">
            伏笔<small v-if="relatedForeshadowCount">{{ relatedForeshadowCount }}</small>
          </button>
          <button :class="{ active: codex.tab === 'chars' }" @click="codex.tab = 'chars'">人物</button>
          <button :class="{ active: codex.tab === 'settings' }" @click="codex.tab = 'settings'">设定</button>
          <button :class="{ active: codex.tab === 'prev' }" @click="codex.tab = 'prev'">上章</button>
        </div>

        <input v-if="codex.tab !== 'prev'" v-model="codex.query" class="inp codex-search" placeholder="筛选名称、内容或标签…" />

        <div class="codex-list">
          <template v-if="codex.tab === 'foreshadow'">
            <div v-if="!codexForeshadows.length" class="hint" style="padding: 16px; text-align: center">无匹配伏笔</div>
            <div v-for="f in codexForeshadows" :key="f.id" class="codex-card" :class="{ hot: f.isRelated && f.status === '未回收' }">
              <div class="cc-top">
                <b>{{ f.title }}</b>
                <span class="badge" :class="f.status === '未回收' ? 'badge-gold' : 'badge-dim'">{{ f.status }}</span>
                <span v-if="f.isRelated && f.status === '未回收'" class="badge badge-pink">本章相关</span>
              </div>
              <div class="cc-meta">
                <span v-if="f.plantedTitle">埋：{{ f.plantedTitle }}</span>
                <span v-if="f.payoffTitle"> → 收：{{ f.payoffTitle }}</span>
              </div>
              <p class="cc-body">{{ f.content }}</p>
            </div>
          </template>

          <template v-else-if="codex.tab === 'chars'">
            <div v-if="!codexCharacters.length" class="hint" style="padding: 16px; text-align: center">无匹配人物</div>
            <div v-for="p in codexCharacters" :key="p.id" class="codex-card" :class="{ hot: p.mentioned }">
              <div class="cc-top">
                <b>{{ p.name }}</b>
                <span v-if="p.alias" class="hint">（{{ p.alias }}）</span>
                <span class="badge" :class="p.status === '在场' ? 'badge-green' : 'badge-dim'">{{ p.status }}</span>
                <span v-if="p.mentioned" class="badge badge-cyan">本章出场</span>
              </div>
              <div class="cc-meta">{{ p.role }}{{ p.age ? ' · ' + p.age + '岁' : '' }}{{ p.camp ? ' · ' + p.camp : '' }}</div>
              <p v-if="p.personality" class="cc-body">{{ p.personality }}</p>
              <p v-if="p.relations" class="cc-body dim">关系：{{ p.relations }}</p>
            </div>
          </template>

          <template v-else-if="codex.tab === 'settings'">
            <div v-if="!codexSettings.length" class="hint" style="padding: 16px; text-align: center">无匹配设定</div>
            <div v-for="s in codexSettings" :key="s.id" class="codex-card">
              <div class="cc-top">
                <b>{{ s.title }}</b>
                <span class="badge badge-violet">{{ s.category }}</span>
              </div>
              <p class="cc-body">{{ truncate(s.content, 240) }}</p>
            </div>
          </template>

          <template v-else>
            <div v-if="!prevChapterObj" class="hint" style="padding: 16px; text-align: center">这是第一章，没有上一章。</div>
            <template v-else>
              <div class="codex-card hot">
                <div class="cc-top"><b>{{ prevChapterObj.title }}</b><span class="badge badge-cyan">{{ fmtNum(countWords(prevChapterObj.content)) }} 字</span></div>
                <p v-if="prevChapterObj.summary || prevChapterObj.outline" class="cc-body">{{ prevChapterObj.summary || prevChapterObj.outline }}</p>
              </div>
              <div v-if="prevChapterObj.stateSnapshot" class="codex-card">
                <div class="cc-top"><b>🗂 上章结束事实快照</b></div>
                <div class="cc-meta" v-if="prevChapterObj.stateSnapshot.time">时间：{{ prevChapterObj.stateSnapshot.time }}</div>
                <div class="cc-meta" v-if="prevChapterObj.stateSnapshot.location">地点：{{ prevChapterObj.stateSnapshot.location }}</div>
                <div class="cc-meta" v-if="prevChapterObj.stateSnapshot.cashOnHand">银钱：{{ prevChapterObj.stateSnapshot.cashOnHand }}</div>
                <p v-if="prevChapterObj.stateSnapshot.summaryDelta" class="cc-body">{{ prevChapterObj.stateSnapshot.summaryDelta }}</p>
              </div>
              <div v-if="prevChapterObj.content" class="codex-card">
                <div class="cc-top"><b>上章结尾原文</b></div>
                <p class="cc-body serif">{{ prevChapterObj.content.slice(-900) }}</p>
              </div>
            </template>
          </template>
        </div>
      </aside>

      <!-- 右侧：边写边聊 · 实时讨论与手术刀改稿面板 -->
      <aside v-if="discuss.open" class="discuss-rail panel" :class="{ wide: discuss.wide }">
        <div class="discuss-head">
          <div class="discuss-title">
            <span>💬 写作讨论与改稿</span>
            <small>串联全库 · 手术刀补丁 · 改前后质检对比</small>
          </div>
          <div class="discuss-head-actions">
            <button v-if="canUndo" class="btn btn-sm btn-undo" title="撤回上一次 AI 改稿" @click="undoLastAiEdit">↶ 撤回</button>
            <button
              class="btn btn-sm"
              :title="discuss.wide ? '切回标准宽度' : '加宽讨论栏方便查看对比'"
              @click="discuss.wide = !discuss.wide"
            >
              {{ discuss.wide ? '⤡ 窄栏' : '⤢ 宽栏' }}
            </button>
            <button class="btn btn-sm" :disabled="!discuss.messages.length || discuss.sending" title="清空本章讨论记录" @click="clearDiscuss">
              清空
            </button>
            <button class="icon-btn" title="收起讨论栏" @click="discuss.open = false">✕</button>
          </div>
        </div>

        <!-- 已串联的全库资料条 -->
        <div class="db-strip">
          <span class="db-strip-tag">已串联全库</span>
          <span
            v-for="s in dbSources"
            :key="s.k"
            class="db-chip"
            :title="s.k === '大纲/资料' ? (discuss.withLibrary ? '全量模式：已带入全部总纲与资料原文' : '智能关联：已自动提取总纲当前卷/阶段切片 + 相关资料考据') : ''"
          >
            {{ s.k }} {{ s.n }}<template v-if="s.k === '大纲/资料'"> · {{ discuss.withLibrary ? '全量' : '智能' }}</template>
          </span>
          <label class="db-lib-toggle" title="关闭时自动提取当前章总纲切片与相关考据；开启则附带全部总纲与资料原文">
            <input type="checkbox" v-model="discuss.withLibrary" :disabled="discuss.sending" />
            <span>含总纲全文</span>
          </label>
        </div>

        <!-- 快捷讨论胶囊 -->
        <div class="discuss-quick">
          <button
            v-for="q in DISCUSS_QUICK"
            :key="q.label"
            class="dq-btn"
            :class="{ 'dq-edit': q.mode === 'edit' }"
            :disabled="discuss.sending"
            @click="sendQuickDiscuss(q)"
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
            <p>查称呼逻辑、讨剧情方案，或用手术刀精准精修局部段落。</p>
            <small>支持「仅讨论 / 直接改稿」切换、多处局部补丁勾选落盘、红绿 Diff 对比与改前后质量体检；所有改稿均可一键「↶ 撤回」。</small>
          </div>

          <div
            v-for="(m, idx) in discuss.messages"
            :key="m.id || idx"
            class="dmsg"
            :class="m.role === 'user' ? 'dmsg-user' : 'dmsg-ai'"
          >
            <div class="dmsg-head">
              <span class="dmsg-role">
                {{ m.role === 'user' ? '作者' : '✦ AI 搭档' }}
                <em v-if="m.intent === 'chat'" class="dmsg-intent">仅讨论</em>
                <em v-else-if="m.intent === 'edit'" class="dmsg-intent edit">改稿</em>
              </span>
              <div class="dmsg-head-r">
                <span v-if="m.createdAt" class="dmsg-time">{{ fmtTime(m.createdAt) }}</span>
                <button
                  v-if="m.role === 'assistant' && m.id && !String(m.id).startsWith('tmp_')"
                  class="dmsg-mini-btn"
                  title="删除本轮问答（防跑偏对话污染上下文）"
                  :disabled="discuss.sending"
                  @click="deleteDiscussTurn(m)"
                >
                  🗑
                </button>
              </div>
            </div>

            <div v-if="m.selection" class="dmsg-quote">
              <span class="dq-tag">引用选段 · {{ fmtNum(countWords(m.selection)) }} 字</span>
              <p>{{ truncate(m.selection, 120) }}</p>
            </div>

            <div class="dmsg-body">{{ m.content }}</div>

            <!-- 改前后零延迟质检对比条 -->
            <div v-if="m.role === 'assistant' && m.diagnostics && m.diagnostics.after" class="dp-diag">
              <span
                class="dp-metric"
                :class="m.diagnostics.after.ai >= m.diagnostics.before.ai ? 'up' : 'down'"
                title="AI 味体检分（越高越像真人）"
              >
                AI味 {{ m.diagnostics.before.ai }}→{{ m.diagnostics.after.ai }}
              </span>
              <span
                class="dp-metric"
                :class="m.diagnostics.after.eng >= m.diagnostics.before.eng ? 'up' : 'down'"
                title="阅读趣味度（开篇/对白/烟火/钩子）"
              >
                趣味 {{ m.diagnostics.before.eng }}→{{ m.diagnostics.after.eng }}
              </span>
              <span
                class="dp-metric"
                :class="(m.diagnostics.after.lintHigh + m.diagnostics.after.lintMed) <= (m.diagnostics.before.lintHigh + m.diagnostics.before.lintMed) ? 'up' : 'down'"
                :title="(m.diagnostics.after.hits && m.diagnostics.after.hits.length) ? '改后残留硬伤：\n' + m.diagnostics.after.hits.join('\n') : '改后硬校验 0 命中'"
              >
                硬伤 {{ m.diagnostics.before.lintHigh + m.diagnostics.before.lintMed }}→{{ m.diagnostics.after.lintHigh + m.diagnostics.after.lintMed }}
              </span>
              <span class="dp-metric neutral">
                {{ m.diagnostics.after.words - m.diagnostics.before.words >= 0 ? '+' : '' }}{{ m.diagnostics.after.words - m.diagnostics.before.words }} 字
              </span>
            </div>

            <!-- 卡片 A：多处手术刀局部补丁 -->
            <div v-if="m.role === 'assistant' && m.editMode === 'patches' && m.patchItems && m.patchItems.length" class="dmsg-patch">
              <div class="dp-head">
                <span class="dp-badge">{{ EDIT_MODE_LABEL.patches }} · {{ m.patchItems.length }} 处</span>
                <span class="dp-wc">✓ {{ countMatchedPatches(m) }}/{{ m.patchItems.length }} 处已定位</span>
                <button class="link-btn" style="margin-left: auto" @click="toggleAllPatches(m)">全选/取消</button>
                <span v-if="m.applied" class="dp-applied">✓ 已全部应用</span>
              </div>

              <div class="dp-patch-list">
                <div
                  v-for="(pt, pi) in m.patchItems"
                  :key="pi"
                  class="dp-patch-item"
                  :class="{ applied: pt.applied, missed: !pt.applied && !isPatchMatched(pt) }"
                >
                  <div class="dpi-head">
                    <label class="dpi-check">
                      <input type="checkbox" v-model="pt.checked" :disabled="pt.applied || !isPatchMatched(pt)" />
                      <b>#{{ pi + 1 }}</b>
                      <span class="dpi-reason">{{ pt.reason || '局部精修' }}</span>
                    </label>
                    <div class="dpi-tags">
                      <span v-if="pt.applied" class="dpi-st ok">✓ 已应用</span>
                      <span v-else-if="isPatchMatched(pt)" class="dpi-st match">✓ 已定位</span>
                      <span v-else class="dpi-st miss">⚠ 原文已变动</span>
                      <button v-if="!pt.applied" class="link-btn" @click="pt.editing = !pt.editing">{{ pt.editing ? '收起' : '微调' }}</button>
                      <button
                        v-if="!pt.applied && isPatchMatched(pt)"
                        class="link-btn"
                        @click="applyDiscussPatches(m, pi)"
                      >
                        应用此条
                      </button>
                    </div>
                  </div>
                  <div class="dpi-diff-del"><span class="dpi-lbl">原</span>{{ pt.find }}</div>
                  <textarea v-if="pt.editing" v-model="pt.draftReplace" class="dp-edit dp-edit-sm" rows="3" spellcheck="false"></textarea>
                  <div v-else class="dpi-diff-add"><span class="dpi-lbl">改</span>{{ pt.draftReplace }}</div>
                </div>
              </div>

              <div class="dp-actions">
                <button
                  class="btn btn-sm btn-neon"
                  :disabled="countCheckedPatches(m) === 0"
                  @click="applyDiscussPatches(m, -1)"
                >
                  ✦ 应用所选 {{ countCheckedPatches(m) }} 处修改
                </button>
                <button class="btn btn-sm" @click="copyDiscussText(m.patchItems.map(p => p.draftReplace).join('\n\n'))">复制改文</button>
                <button class="btn btn-sm" :disabled="discuss.sending" @click="retryDiscussTurn(idx)">↻ 重试</button>
              </div>
            </div>

            <!-- 卡片 B：单块改稿（带 红绿 Diff 对比 / 编辑 双视图） -->
            <div v-else-if="m.role === 'assistant' && m.editText" class="dmsg-patch">
              <div class="dp-head">
                <span class="dp-badge">{{ EDIT_MODE_LABEL[m.editMode] || '修改稿' }}</span>
                <span class="dp-wc">
                  {{ fmtNum(countWords(m.draftText)) }} 字
                  <template v-if="m.editMode !== 'append'">
                    ({{ diffWordDelta(m, idx) >= 0 ? '+' : '' }}{{ diffWordDelta(m, idx) }})
                  </template>
                </span>
                <div v-if="m.editMode !== 'append'" class="dp-tabs">
                  <button class="dp-tab" :class="{ active: m.viewTab === 'diff' }" @click="m.viewTab = 'diff'">对比</button>
                  <button class="dp-tab" :class="{ active: m.viewTab === 'edit' }" @click="m.viewTab = 'edit'">编辑</button>
                </div>
                <span v-if="m.applied" class="dp-applied">✓ 已应用</span>
              </div>

              <!-- 红绿段落对比视图 -->
              <div v-if="m.viewTab === 'diff' && m.editMode !== 'append'" class="dp-diff-box">
                <template v-for="(op, oi) in buildCompactDiff(m, idx)" :key="oi">
                  <div v-if="op.type === 'fold'" class="dp-diff-fold">…… 略过 {{ op.count }} 段未改动正文 ……</div>
                  <div v-else-if="op.type === 'eq'" class="dp-diff-eq">{{ op.text }}</div>
                  <div v-else-if="op.type === 'del'" class="dp-diff-del">- {{ op.text }}</div>
                  <div v-else-if="op.type === 'add'" class="dp-diff-add">+ {{ op.text }}</div>
                </template>
              </div>

              <!-- 可微调文本编辑视图 -->
              <textarea v-else v-model="m.draftText" class="dp-edit" rows="7" spellcheck="false"></textarea>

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
                <button class="btn btn-sm" :disabled="discuss.sending" @click="retryDiscussTurn(idx)">↻ 重试</button>
              </div>
            </div>

            <!-- 普通讨论回复底部快捷操作 -->
            <div v-else-if="m.role === 'assistant'" class="dmsg-foot">
              <button class="link-btn" :disabled="discuss.sending" @click="askToWritePatches">✂ 出局部补丁</button>
              <button class="link-btn" :disabled="discuss.sending" @click="askToWriteEdit">✎ 按此写整章改稿</button>
              <button class="link-btn" :disabled="discuss.sending" @click="retryDiscussTurn(idx)">↻ 重试</button>
              <button class="link-btn" @click="copyDiscussText(m.content)">复制</button>
            </div>
          </div>

          <div v-if="discuss.sending" class="ai-loading discuss-loading-row">
            <div class="loader"></div>
            <span>
              {{ discuss.mode === 'chat' ? '正在对照全库诊断与推演' : '正在对照全库思考与起草改稿' }}…
              <b v-if="discuss.elapsedSec">{{ discuss.elapsedSec }}s</b>
            </span>
            <button class="btn btn-sm discuss-stop" @click="stopDiscuss">■ 停止</button>
          </div>
          <div v-if="discuss.error" class="ai-error">⚠ {{ discuss.error }}</div>
        </div>

        <!-- 选段引用提示 + 模式切换 + 输入区 -->
        <div class="discuss-compose">
          <div class="discuss-mode-bar">
            <span class="dm-label">模式</span>
            <button
              v-for="md in DISCUSS_MODES"
              :key="md.id"
              class="dm-pill"
              :class="{ active: discuss.mode === md.id }"
              :title="md.tip"
              :disabled="discuss.sending"
              @click="discuss.mode = md.id"
            >
              {{ md.label }}
            </button>
          </div>

          <div v-if="discuss.selection" class="discuss-sel active">
            <div class="ds-top">
              <span>📎 已引用选段（{{ fmtNum(countWords(discuss.selection)) }} 字）· AI 将精准改这段</span>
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
              :placeholder="discuss.mode === 'chat' ? '输入想讨论的剧情、称呼或逻辑疑问（仅讨论不改正文）· Enter 发送' : discuss.mode === 'edit' ? '直接下达修改指令（如：把这几处称呼错乱和进门试探戏改顺）· Enter 发送' : '输入讨论想法或修改要求（选段后可精准局部改）· Enter 发送，Shift+Enter 换行'"
              @keydown="onDiscussKeydown"
            ></textarea>
            <button v-if="discuss.sending" class="btn discuss-send discuss-stop" @click="stopDiscuss">■ 停止</button>
            <button v-else class="btn btn-neon discuss-send" :disabled="!discuss.input.trim()" @click="sendDiscuss()">
              发送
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
            <span v-for="s in dbSources" :key="s.k" class="db-chip">
              {{ s.k }} {{ s.n }}
            </span>
            <span
              v-if="ai.memoryMeta && ai.memoryMeta.budget"
              class="db-chip pack-chip"
              role="button"
              tabindex="0"
              title="预览本章章节数据包"
              @click="openPack"
              @keydown.enter.prevent="openPack"
            >▤ 写作包 {{ ai.memoryMeta.budget.chars }} 字</span>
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
              <span class="hint">字数：</span>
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
              <input
                v-model.number="ai.targetWords"
                type="number"
                min="600"
                max="6000"
                step="100"
                class="inp"
                style="width: 78px; padding: 2px 6px; font-size: 12px"
                title="自定义目标字数"
                :disabled="ai.loading"
              />
            </div>
          </div>

          <div class="hint" style="margin-top: -4px">{{ activeAiTask.hint }}</div>

          <textarea
            v-model="ai.instruction"
            class="inp"
            rows="2"
            :disabled="ai.loading"
            placeholder="补充要求（可留空）：如「重点写死账债转股交锋，收在船契落印那一拍」"
          ></textarea>

          <!-- 可选折叠：分镜脚本（默认收起，一键生成全文时若为空会自动生成） -->
          <div class="ai-plan-box">
            <div class="ai-plan-head">
              <span class="ap-title">📋 分镜脚本</span>
              <span v-if="ai.planLoading" class="ap-tag loading">生成中…</span>
              <span v-else-if="ai.plan" class="ap-tag cached">已就绪</span>
              <span v-else class="ap-tag">点「一键生成全文」时自动生成</span>
              <div class="ap-actions">
                <button
                  class="btn btn-sm"
                  :disabled="ai.planLoading || ai.loading"
                  @click="ai.planExpanded = true; loadChapterPlan(true)"
                >
                  {{ ai.planLoading ? '生成中…' : ai.plan ? '↻ 重生成' : '先看脚本' }}
                </button>
                <button v-if="ai.plan || ai.planError" class="btn btn-sm" @click="ai.planExpanded = !ai.planExpanded">
                  {{ ai.planExpanded ? '收起' : '查看/编辑' }}
                </button>
              </div>
            </div>
            <div v-if="ai.planLoading" class="ai-loading" style="padding: 8px 2px">
              <div class="loader"></div>
              <span>正在梳理本章细纲与上章结尾，生成分镜脚本…</span>
            </div>
            <div v-else-if="ai.planError" class="ai-error">⚠ {{ ai.planError }}</div>
            <textarea
              v-else-if="ai.planExpanded"
              v-model="ai.plan"
              class="ai-plan-edit"
              rows="6"
              spellcheck="false"
              placeholder="分镜脚本将自动生成在这里，可按需微调…"
              @blur="saveEditedPlan"
            ></textarea>
          </div>

          <label class="toggle" style="padding-left: 0">
            <input type="checkbox" v-model="ai.autoReview" :disabled="ai.loading || ai.planLoading" />
            <span class="tk"></span>
            <span class="tt">
              <b>写后自动审稿 + 外科修稿（推荐开启）</b>
              <small>按「写作风格」规则自动查称呼、现代词、感叹号咆哮体与逻辑硬伤，发现问题直接修稿</small>
            </span>
          </label>

          <div class="ai-result-actions">
            <button class="btn btn-neon" :disabled="ai.loading || ai.planLoading || ai.reviewBusy" @click="runAi(false)">
              <template v-if="ai.loading">{{ ai.stageText || '生成中…' }}</template>
              <template v-else-if="ai.result">↻ 重新生成</template>
              <template v-else-if="ai.task === 'fromSummary'">✦ 一键生成全文（约 {{ ai.targetWords }} 字）</template>
              <template v-else-if="ai.task === 'dramatize'">🔥 一键去AI精修本章</template>
              <template v-else>✦ 一键续写（约 {{ ai.targetWords }} 字）</template>
            </button>
            <button class="btn btn-ai" :disabled="ai.loading || ai.reviewBusy || !(ai.result || (ch.content || '').trim())" @click="runBodyReview(false)">
              {{ ai.reviewBusy ? '审稿中…' : '🛡 独立审稿' }}
            </button>
            <button v-if="ai.review && !ai.review.passed && !ai.review.repaired" class="btn btn-undo" :disabled="ai.loading || ai.reviewBusy" @click="runBodyReview(true)">
              {{ ai.reviewBusy ? '修稿中…' : '✦ 按报告自动修稿' }}
            </button>
            <span v-if="ai.meta" class="hint" style="align-self: center; margin-left: 4px">{{ ai.meta }}</span>
          </div>

          <!-- 跨章事实互审结果卡（长记忆防穿帮） -->
          <div v-if="ai.crossAudit" class="ai-review-box" :class="{ ok: ai.crossAudit.passed, warn: !ai.crossAudit.passed }">
            <div class="ai-plan-head">
              <span class="ap-title">
                🔍 跨章事实互审：<b>{{ ai.crossAudit.score }} 分</b>
                <template v-if="ai.crossAudit.passed"> · 长记忆一致</template>
                <template v-else> · 发现 {{ (ai.crossAudit.conflicts || []).length }} 处跨章冲突</template>
              </span>
              <div class="ap-actions">
                <button class="btn btn-sm" @click="ai.crossAuditExpanded = !ai.crossAuditExpanded">
                  {{ ai.crossAuditExpanded ? '收起' : '展开详情' }}
                </button>
              </div>
            </div>
            <div v-if="ai.crossAudit.summary" class="rv-summary">{{ ai.crossAudit.summary }}</div>
            <div v-if="ai.crossAuditExpanded" class="rv-body">
              <div v-if="ai.crossAudit.conflicts && ai.crossAudit.conflicts.length" class="rv-list">
                <div v-for="(cf, ci) in ai.crossAudit.conflicts" :key="ci" class="rv-item" :class="'sev-' + (cf.severity || 'med')">
                  <div class="rv-item-head">
                    <span class="rv-sev">{{ cf.severity === 'high' ? '严重' : cf.severity === 'low' ? '轻微' : '中度' }}</span>
                    <span class="rv-type">{{ ({ item_teleport: '物品瞬移', knowledge_leak: '认知穿帮', money_math_drift: '银钱/日期漂移', persona_drift: '隔章人设冲突', foreshadow_conflict: '伏笔冲突' })[cf.category] || cf.category }}</span>
                    <span class="rv-prob">{{ cf.problem }}</span>
                  </div>
                  <div v-if="cf.currentQuote" class="rv-quote">本章：「{{ cf.currentQuote }}」</div>
                  <div v-if="cf.priorRef" class="hint" style="font-size: 12px">前文出处：{{ cf.priorRef }}</div>
                  <div v-if="cf.fix" class="rv-fix">→ 改法：{{ cf.fix }}</div>
                </div>
              </div>
              <div v-if="ai.crossAudit.verifiedFacts && ai.crossAudit.verifiedFacts.length" class="rv-lint" style="margin-top: 4px">
                <span v-for="(vf, vi) in ai.crossAudit.verifiedFacts" :key="vi" class="rv-pill">✓ {{ vf }}</span>
              </div>
            </div>
          </div>

          <!-- 双维度体检卡：深层 AI 味 + 阅读趣味度 -->
          <div
            v-if="ai.aiFlavor || ai.engagement"
            class="ai-review-box"
            :class="{ ok: (!ai.aiFlavor || ai.aiFlavor.score >= 88) && (!ai.engagement || ai.engagement.score >= 80), warn: (ai.aiFlavor && ai.aiFlavor.score < 88) || (ai.engagement && ai.engagement.score < 80) }"
          >
            <div class="ai-plan-head">
              <span v-if="ai.aiFlavor" class="ap-title">
                🧪 活人感：
                <b v-if="ai.aiFlavorBefore">{{ ai.aiFlavorBefore.score }} → {{ ai.aiFlavor.score }} 分</b>
                <b v-else>{{ ai.aiFlavor.score }} 分</b>
                · {{ ai.aiFlavor.verdict }}
              </span>
              <span v-if="ai.engagement" class="ap-title" style="margin-left: 6px">
                🔥 趣味度：
                <b v-if="ai.engagementBefore">{{ ai.engagementBefore.score }} → {{ ai.engagement.score }} 分</b>
                <b v-else>{{ ai.engagement.score }} 分</b>
                · {{ ai.engagement.verdict }}
              </span>
              <span v-if="ai.engagement && ai.engagement.dimensions" class="ap-tag">
                开篇 {{ ai.engagement.dimensions.opening }}/25 · 对白 {{ ai.engagement.dimensions.dialogue }}/25 · 烟火 {{ ai.engagement.dimensions.sensory }}/25 · 钩子 {{ ai.engagement.dimensions.hook }}/25
              </span>
              <div class="ap-actions">
                <button class="btn btn-sm" @click="ai.aiFlavorExpanded = !ai.aiFlavorExpanded">{{ ai.aiFlavorExpanded ? '收起' : '展开' }}</button>
              </div>
            </div>
            <div v-if="ai.aiFlavorExpanded" class="rv-body">
              <div v-if="(ai.aiFlavor && ai.aiFlavor.hits && ai.aiFlavor.hits.length) || (ai.engagement && ai.engagement.warnings && ai.engagement.warnings.length)" class="rv-lint">
                <span v-for="(h, hi) in (ai.aiFlavor ? ai.aiFlavor.hits.slice(0, 10) : [])" :key="'af-' + hi" class="rv-pill" :class="'sev-' + h.severity">{{ h.msg }}</span>
                <span v-for="(w, wi) in (ai.engagement ? ai.engagement.warnings : [])" :key="'eng-' + wi" class="rv-pill sev-med">趣味提醒：{{ w }}</span>
              </div>
              <div v-else class="hint">
                未命中结构性 AI 腔（无碎片回车、自问自答、捧哏对白或文艺金句结尾），{{ ai.engagement && ai.engagement.strengths && ai.engagement.strengths.length ? '亮点：' + ai.engagement.strengths.join('、') : '节奏与可读性良好' }}。
              </div>
            </div>
          </div>

          <!-- 审稿门禁结果卡 -->
          <div v-if="ai.review" class="ai-review-box" :class="{ ok: ai.review.passed, warn: !ai.review.passed }">
            <div class="ai-plan-head">
              <span class="ap-title">
                🛡 审稿门禁：
                <b v-if="ai.review.score != null">逻辑 {{ ai.review.score }}</b>
                <template v-if="ai.review.aiScore != null"> / 活人感 <b>{{ ai.review.aiScore }}</b></template>
                <template v-if="ai.review.engagementScore != null"> / 趣味 <b>{{ ai.review.engagementScore }}</b></template>
                <template v-if="ai.review.repaired"> · 已自动外科修稿</template>
                <template v-else-if="ai.review.passed"> · 通过</template>
                <template v-else-if="ai.review.error"> · {{ ai.review.error }}</template>
                <template v-else> · 发现 {{ (ai.review.issues || []).length }} 处待修</template>
              </span>
              <span v-if="ai.review.lint && ai.review.lint.hits && ai.review.lint.hits.length" class="ap-tag">
                代码扫描 {{ ai.review.lint.hits.length }} 项
              </span>
              <span v-else-if="ai.review.lint" class="ap-tag cached">代码扫描 0 硬伤</span>
              <div class="ap-actions">
                <button class="btn btn-sm" @click="ai.reviewExpanded = !ai.reviewExpanded">
                  {{ ai.reviewExpanded ? '收起' : '展开详情' }}
                </button>
              </div>
            </div>
            <div v-if="ai.review.summary" class="rv-summary">{{ ai.review.summary }}</div>
            <div v-if="ai.review.repairNote" class="hint">{{ ai.review.repairNote }}</div>
            <div v-if="ai.reviewExpanded" class="rv-body">
              <div v-if="ai.review.lint && ai.review.lint.hits && ai.review.lint.hits.length" class="rv-lint">
                <span v-for="(h, hi) in ai.review.lint.hits" :key="hi" class="rv-pill" :class="'sev-' + h.severity">{{ h.msg }}</span>
              </div>
              <div v-if="ai.review.issues && ai.review.issues.length" class="rv-list">
                <div v-for="(it, ii) in ai.review.issues" :key="ii" class="rv-item" :class="'sev-' + (it.severity || 'med')">
                  <div class="rv-item-head">
                    <span class="rv-sev">{{ it.severity === 'high' ? '严重' : it.severity === 'low' ? '轻微' : '中度' }}</span>
                    <span class="rv-type">{{ ({ logic: '逻辑', dialogue: '对话', continuity: '连贯', ai_flavor: 'AI腔', boring: '偏平枯燥', hook: '开篇/钩子', anachronism: '出戏词', repeat: '重复' })[it.type] || it.type }}</span>
                    <span class="rv-prob">{{ it.problem }}</span>
                  </div>
                  <div v-if="it.quote" class="rv-quote">「{{ it.quote }}」</div>
                  <div v-if="it.fix" class="rv-fix">→ 建议：{{ it.fix }}</div>
                </div>
              </div>
              <div v-else-if="ai.review.passed" class="hint">未发现逻辑矛盾、深层 AI 腔或明显枯燥流水账。</div>
            </div>
          </div>

          <div v-if="ai.loading" class="ai-loading">
            <div class="loader"></div>
            <span>{{ ai.stageText || 'DeepSeek 正在按本书风格写作并执行门禁审校…' }}</span>
          </div>
          <div v-if="ai.error" class="ai-error">⚠ {{ ai.error }}</div>
          <template v-if="ai.result">
            <div v-if="['fromSummary', 'polish', 'dramatize'].includes(ai.task) && (ch.content || '').trim()" style="display: flex; align-items: center; gap: 8px">
              <button class="btn btn-sm" :class="{ 'btn-neon': !ai.showDiff }" @click="ai.showDiff = false">编辑文本</button>
              <button class="btn btn-sm" :class="{ 'btn-neon': ai.showDiff }" @click="ai.showDiff = true">对比正文差异（Diff）</button>
            </div>
            <div v-if="ai.showDiff && aiResultDiffOps.length" class="diff-view">
              <div v-for="(op, di) in aiResultDiffOps" :key="di" class="diff-line" :class="'d-' + op.type">
                <span class="diff-sign">{{ op.type === 'add' ? '+' : op.type === 'del' ? '−' : ' ' }}</span>
                <span class="diff-text">{{ op.text }}</span>
              </div>
            </div>
            <textarea v-else v-model="ai.result" class="ai-result" rows="13" spellcheck="false"></textarea>
            <div class="ai-result-actions">
              <button
                v-if="['fromSummary', 'polish', 'dramatize'].includes(ai.task)"
                class="btn btn-neon"
                :disabled="ai.loading"
                @click="aiReplace"
              >
                ✦ 写入 / 替换本章正文
              </button>
              <button
                class="btn"
                :class="!['fromSummary', 'polish', 'dramatize'].includes(ai.task) ? 'btn-neon' : ''"
                :disabled="ai.loading"
                @click="aiAppend"
              >
                ＋ 追加到正文末尾
              </button>
              <button
                v-if="!['fromSummary', 'polish', 'dramatize'].includes(ai.task)"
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

    <!-- 本章章节数据包预览抽屉（只读，与 AI 写作调用共用同一份装配逻辑） -->
    <aside v-if="ai.open && ai.packOpen" class="pack-drawer" role="dialog" aria-modal="true" aria-label="本章章节数据包">
      <div class="pack-head">
        <div class="pack-head-main">
          <h2>▤ 本章章节数据包</h2>
          <div v-if="ai.packData" class="pack-sub">
            {{ ai.packData.title }}（第 {{ ai.packData.order }} / {{ ai.packData.total }} 章）<template v-if="ai.packData.prevTitle"> · 上一章：{{ ai.packData.prevTitle }}</template><template v-if="ai.packData.nextTitle"> · 下一章：{{ ai.packData.nextTitle }}</template>
          </div>
          <div v-else class="pack-sub">{{ ch ? ch.title : '' }}</div>
        </div>
        <div class="pack-actions">
          <button class="btn btn-sm" :disabled="ai.packLoading" title="重新装配（同章同数据 5 分钟内服务端复用缓存）" @click="loadPack">
            {{ ai.packLoading ? '加载中…' : '↻ 刷新' }}
          </button>
          <button class="btn btn-sm" :disabled="!ai.packData" @click="copyPackText">复制全文</button>
          <button class="icon-btn" title="关闭 (Esc)" @click="closePack">✕</button>
        </div>
      </div>
      <div class="pack-note">
        这份数据包与 AI 写本章时收到的资料是同一套（细纲 / 上章快照与结尾原文 / 人物卡 / 设定考据 / 长记忆召回 / 硬算术规则）；只读，要改资料请到对应模块。AI 调用若附带额外要求，会额外参与跨章召回，不改变本页内容。
      </div>
      <div v-if="ai.packLoading" class="ai-loading" style="padding: 18px 20px">
        <div class="loader"></div>
        <span>正在从数据库装配本章数据包…</span>
      </div>
      <div v-else-if="ai.packError" class="pack-error">
        <div class="ai-error">⚠ {{ ai.packError }}</div>
        <button class="btn btn-sm" @click="loadPack">重试</button>
      </div>
      <div v-else-if="ai.packData" class="pack-body">
        <div class="pack-meta">
          <span class="db-chip">共 {{ ai.packData.text.length }} 字 ≈ {{ fmtNum(ai.packData.tokens) }} tokens</span>
          <span class="db-chip" :class="{ warn: ai.packData.budget.dropped.length }" :title="'写作包预算上限 ' + ai.packData.budget.limit + ' 字'">预算上限 {{ ai.packData.budget.limit }} 字</span>
          <span class="db-chip">{{ ai.packData.sections.length }} 节</span>
          <span
            v-if="ai.packData.cache"
            class="db-chip"
            :class="{ 'pack-hit': ai.packData.cache.globalHit }"
            :title="'本章资料块（设定 / 总纲切片 / 考据 / 伏笔 / 时间线 / 硬事实记忆）按章精准匹配缓存；资料更新时立刻重建'"
          >资料块{{ ai.packData.cache.globalHit ? '缓存命中' : '已重建' }} · 第 {{ ai.packData.cache.rangeFrom }} 章</span>
          <span v-if="ai.packData.budget.dropped.length" class="db-chip warn" :title="'超预算被整节摘除：' + ai.packData.budget.dropped.join('、')">降级摘除 {{ ai.packData.budget.dropped.length }} 节</span>
          <span class="db-chip">人物卡 {{ ai.packData.stats.castCount }}</span>
          <span class="db-chip">设定 {{ ai.packData.stats.settingsPicked }}</span>
          <span v-if="ai.packData.stats.libCardsCount" class="db-chip">考据 {{ ai.packData.stats.libCardsCount }}</span>
          <span v-if="ai.packData.stats.outlineSlicesCount" class="db-chip">总纲切片 {{ ai.packData.stats.outlineSlicesCount }}</span>
          <span v-if="ai.packData.stats.foreshadowCount" class="db-chip">伏笔 {{ ai.packData.stats.foreshadowCount }}</span>
          <span v-if="ai.packData.stats.recalled" class="db-chip">BM25 召回 {{ ai.packData.stats.recalled }}</span>
          <span v-if="ai.packData.stats.hasLedger" class="db-chip">时序账本 ✓</span>
          <span class="pack-expand">
            <button class="btn btn-sm" @click="packAll(true)">全部展开</button>
            <button class="btn btn-sm" @click="packAll(false)">全部收起</button>
          </span>
        </div>
        <div class="pack-secs">
          <div v-for="s in ai.packData.sections" :key="s.key" class="pack-sec" :class="{ closed: ai.packCollapsed[s.key] }">
            <button class="pack-sec-head" :title="ai.packCollapsed[s.key] ? '点击展开' : '点击收起'" @click="togglePackSec(s.key)">
              <span class="pack-caret">{{ ai.packCollapsed[s.key] ? '▸' : '▾' }}</span>
              <span class="pack-sec-title">{{ s.title }}</span>
              <span class="pack-sec-key">{{ s.key }} · P{{ s.priority }}</span>
              <span class="pack-sec-chars">{{ s.chars }} 字</span>
            </button>
            <pre v-if="!ai.packCollapsed[s.key]" class="pack-sec-text">{{ s.text }}</pre>
          </div>
        </div>
      </div>
    </aside>

    <!-- 版本历史与 Diff 回滚弹窗 -->
    <div v-if="rev.open" class="modal-mask" @click.self="rev.open = false">
      <div class="modal rev-modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>◷ 版本历史与 Diff 回滚 · {{ ch.title }}</h2>
          <div style="display: flex; gap: 8px; align-items: center">
            <button class="btn btn-sm btn-neon" :disabled="rev.saving" @click="saveManualRevision">
              {{ rev.saving ? '保存中…' : '＋ 保存当前快照' }}
            </button>
            <button class="icon-btn" title="关闭 (Esc)" @click="rev.open = false">✕</button>
          </div>
        </div>
        <div class="modal-body rev-body">
          <div v-if="rev.loading" class="ai-loading"><div class="loader"></div><span>加载历史版本…</span></div>
          <div v-else-if="!rev.list.length" class="empty" style="margin: 0; grid-column: 1 / -1">
            <h3>暂无历史快照</h3>
            <p>以后每次使用 AI 写入/替换/润色正文时都会自动备份；也可以点击右上角手动保存里程碑。</p>
          </div>
          <template v-else>
            <aside class="rev-list">
              <div
                v-for="r in rev.list"
                :key="r.id"
                class="rev-item"
                :class="{ active: r.id === rev.selectedId }"
                @click="selectRevision(r.id)"
              >
                <div class="rev-label">{{ r.label }}</div>
                <div class="rev-meta">{{ fmtTime(r.createdAt) }} · {{ fmtNum(r.wordCount) }} 字</div>
                <button class="rev-del" title="删除此快照" @click.stop="deleteRevision(r.id)">✕</button>
              </div>
            </aside>
            <div class="rev-detail">
              <div v-if="rev.detailLoading" class="ai-loading"><div class="loader"></div><span>读取快照…</span></div>
              <template v-else-if="rev.selected">
                <div class="rev-detail-head">
                  <div>
                    <b>{{ rev.selected.label }}</b>
                    <span class="hint" style="margin-left: 8px">
                      快照 {{ fmtNum(rev.selected.wordCount) }} 字 → 当前 {{ fmtNum(countWords(ch.content)) }} 字
                      （<span style="color: var(--green)">+{{ revDiffStats.add }}</span> / <span style="color: #ff8ca3">-{{ revDiffStats.del }}</span> 段）
                    </span>
                  </div>
                  <div style="display: flex; gap: 8px; align-items: center">
                    <label class="db-lib-toggle"><input type="checkbox" v-model="rev.onlyDiff" /><span>只看差异</span></label>
                    <button class="btn btn-sm btn-undo" :disabled="rev.restoring" @click="restoreRevision">
                      {{ rev.restoring ? '回滚中…' : '↺ 回滚到此版本' }}
                    </button>
                  </div>
                </div>
                <div class="diff-view rev-diff">
                  <template v-for="(op, di) in revDiffOps" :key="di">
                    <div v-if="!rev.onlyDiff || op.type !== 'eq'" class="diff-line" :class="'d-' + op.type">
                      <span class="diff-sign">{{ op.type === 'add' ? '+' : op.type === 'del' ? '−' : ' ' }}</span>
                      <span class="diff-text">{{ op.text }}</span>
                    </div>
                  </template>
                  <div v-if="revDiffStats.add === 0 && revDiffStats.del === 0" class="hint" style="padding: 12px; text-align: center">
                    该快照与当前正文完全一致。
                  </div>
                </div>
              </template>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- 新增人物弹窗 -->
    <div v-if="charDlg.open" class="modal-mask" @click.self="closeCharDlg">
      <div class="modal char-modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>＋ 新增人物 · {{ ch.title }}</h2>
          <button class="icon-btn" title="关闭 (Esc)" @click="closeCharDlg">✕</button>
        </div>
        <div class="modal-body char-body">
          <div class="char-top">
            <div class="char-kind-row">
              <span class="char-label">人物类型</span>
              <button
                v-for="k in CHAR_KINDS"
                :key="k"
                class="chip"
                :class="{ on: charDlg.kind === k }"
                @click="charDlg.kind = k"
              >
                {{ k }}
              </button>
            </div>
            <div class="char-need-row">
              <input
                v-model="charDlg.roleNeed"
                class="char-need-input"
                placeholder="这个人的作用（可空，如：给主角传话的码头小贩只用一次 / 主角团的账房副手）"
                @keydown.enter.prevent="genCharacter"
              />
              <button class="btn btn-sm btn-char" :disabled="charDlg.loading" @click="genCharacter">
                {{ charDlg.loading ? '生成中…' : '✦ AI 生成' }}
              </button>
            </div>
            <div v-if="charDlg.loading" class="ai-loading" style="padding: 4px 0">
              <div class="loader"></div>
              <span>正在根据当前剧情与全库人物，生成一个合理不突兀的{{ charDlg.kind }}…</span>
            </div>
            <div v-if="charDlg.error" class="ai-error">⚠ {{ charDlg.error }}</div>
            <div v-if="charDlg.meta" class="hint">{{ charDlg.meta }}</div>
          </div>

          <div class="char-form">
            <div class="char-grid">
              <label>姓名<span class="req">*</span><input v-model="charDlg.f.name" placeholder="角色姓名或浑名" /></label>
              <label>字号 / 别称<input v-model="charDlg.f.alias" placeholder="可空" /></label>
              <label>身份 / 职业<input v-model="charDlg.f.role" placeholder="角色身份或行当" /></label>
              <label>阵营 / 归属<input v-model="charDlg.f.camp" placeholder="所属地域、势力或阵营" /></label>
              <label>状态
                <select v-model="charDlg.f.status">
                  <option v-for="s in ['在场', '离场', '死亡']" :key="s" :value="s">{{ s }}</option>
                </select>
              </label>
              <label>年龄<input v-model="charDlg.f.age" placeholder="如：40" /></label>
              <label>首次出场<input v-model="charDlg.f.firstChapter" placeholder="如：第1章" /></label>
              <label>标签<input v-model="charDlg.f.tags" placeholder="逗号分隔，如：配角,市井" /></label>
            </div>
            <label class="char-full">外貌 / 标志物<textarea v-model="charDlg.f.appearance" rows="2" placeholder="1 句，给一个可记住的细节"></textarea></label>
            <label class="char-full">性格<textarea v-model="charDlg.f.personality" rows="2"></textarea></label>
            <label class="char-full">人物关系<textarea v-model="charDlg.f.relations" rows="2" placeholder="一句话，或「无」"></textarea></label>
            <label class="char-full">作者备注<textarea v-model="charDlg.f.notes" rows="2" placeholder="怎么用、何时退场或成长"></textarea></label>
          </div>

          <div class="char-foot">
            <label class="char-write-opt" title="保存后由 AI 根据本章剧情与文风，写一段该人物自然出场的正文，追加到本章末尾（可用顶部「↶ 撤回」还原）">
              <input type="checkbox" v-model="charDlg.writeInChapter" />
              <span>同时让「{{ charDlg.f.name || '该人物' }}」在本章正文自然出场</span>
            </label>
            <button class="btn" :disabled="charDlg.loading || charDlg.saving" @click="closeCharDlg">取消</button>
            <button class="btn btn-neon" :disabled="charDlg.loading || charDlg.saving" @click="saveCharacter">
              {{ charDlg.saving ? '保存并写入中…' : (charDlg.writeInChapter ? '＋ 入库并写入本章' : '＋ 保存到人物库') }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
