<script setup>
import { computed, reactive, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { countWords, dateStr, timeStr, fmtNum, fmtTime, copyText, truncate, diffParagraphs } from '../utils.js';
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
      lastSaved = { id: c.id, content: c.content, title: c.title, outline: c.outline, summary: c.summary };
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

/* ---------- 自动保存：500ms 防抖 + 串行队列 + 循环吸收最新输入 ---------- */
let saveTimer = null;
let savePromise = null;
let lastSaved = { id: null, content: '', title: '', outline: '', summary: '' };

function isDirty(c) {
  return (
    !!c &&
    (lastSaved.id !== c.id ||
      lastSaved.content !== c.content ||
      lastSaved.title !== c.title ||
      lastSaved.outline !== c.outline ||
      lastSaved.summary !== c.summary)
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
      const sent = { id: c.id, content: c.content, title: c.title, outline: c.outline, summary: c.summary };
      const res = await api.patch(`/projects/${store.currentId}/chapters/${c.id}`, {
        content: sent.content,
        title: sent.title || '新章节',
        outline: sent.outline,
        summary: sent.summary,
      });
      lastSaved = { ...sent, title: res.item.title };
      if (store.activeChapterId === c.id) {
        c.wordCount = res.item.wordCount;
        c.updatedAt = res.item.updatedAt;
        if (res.dailyLog) store.project.dailyLog = res.dailyLog;
      }
      if (c.content === sent.content && c.title === sent.title && c.outline === sent.outline && c.summary === sent.summary) break;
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
function onBodyChange(v) {
  const c = ch.value;
  if (!c) return;
  const oldWc = countWords(c.content);
  c.content = v;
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

function onOutlineInput(e) {
  const c = ch.value;
  if (!c) return;
  c.outline = e.target.value;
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
const AI_TASKS = [
  { k: 'fromSummary', label: '✦ 按脚本写整章', hint: '按高能戏剧分镜脚本写出 2500—3000 字完整章节（默认两幕连贯大戏，冲突不断、章末活钩子）', words: 2800, presets: [2500, 2800, 3000] },
  { k: 'rehearse', label: '🎭 戏台排演', hint: '先排一场 600—950 字带私心与锋芒的活人对手戏，满意后一键融进整章！彻底告别木头配角与无聊流水账', words: 0, presets: [] },
  { k: 'dramatize', label: '🔥 去AI提趣味', hint: '专治“一股AI味、枯燥像流水账”：合并碎片回车、杀自问自答、救活配角捧哏对白、补烟火反差与活钩子', words: 0, presets: [] },
  { k: 'continue', label: '按脚本续写', hint: '接当前正文继续往下演透下一幕戏', words: 1200, presets: [800, 1200, 2000, 2800] },
  { k: 'polish', label: '精细润色', hint: '保情节与数字，专修腔调、节奏与烟火质感', words: 0, presets: [] },
  { k: 'check', label: '毒舌体检', hint: '深层AI味 / 枯燥点 / 现代词 / 人设 / 史实 / 伏笔', words: 0, presets: [] },
  { k: 'free', label: '自由指令', hint: '按你的要求协助', words: 0, presets: [] },
];
const WRITE_MODES = [
  { k: 'twoPart', label: '两幕连贯（推荐）', tip: '上半幕入戏拉扯 + 下半幕反转留钩，连贯不断档、无碎片缝合感' },
  { k: 'singlePass', label: '一气呵成（单遍）', tip: '整章单遍直出，最适合单场景高密度辩论/算账戏' },
  { k: 'scenes', label: '精细分场（4场）', tip: '四场逐段推进+交接卡，适合多地点频繁切换章节' },
];
const STYLE_PRESETS = [
  { k: 'ming_craft', label: '本书招牌·烟火冷幽默', tip: '七月新番硬核考据 × 榴弹怕水冷幽默反差 × 贼道三痴烟火白描' },
  { k: 'plainspoken', label: '极致白描脱水', tip: '吸收 plainspoken-writing：砍光副词泡沫与心理独白，冷硬如刀（适合危机/清算章）' },
  { k: 'banter_rich', label: '市井群像损话', tip: '高密度鲜活群像互怼、底层小聪明与错位喜剧（适合酒肆/码头/讲价章）' },
  { k: 'high_tension', label: '密室高压智斗', tip: '密闭空间对峙、信息差层层剥皮、算盘与律法步步紧逼（适合对账/谈判/掀桌章）' },
];
const ai = reactive({
  open: false,
  task: 'fromSummary',
  writeMode: 'twoPart',
  stylePreset: 'ming_craft',
  instruction: '',
  withLibrary: false,
  autoReview: true,
  loading: false,
  result: '',
  error: '',
  meta: '',
  targetWords: 2800,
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
  // 章节戏剧分镜脚本（打开 AI 助手自动按总纲 + 本章细纲生成并缓存）
  plan: '',
  planLoading: false,
  planError: '',
  planCached: false,
  planExpanded: true,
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

const activeAiTask = computed(() => AI_TASKS.find((x) => x.k === ai.task) || AI_TASKS[0]);

function selectAiTask(k) {
  ai.task = k;
  const t = AI_TASKS.find((x) => x.k === k);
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
  ai.crossAudit = null;
  ai.planExpanded = true;
  // 本章不足 1800 字 → 默认「按思路完善整章（2800 字）」；已写较长 → 默认「按思路续写」
  selectAiTask(countWords(c.content) < 1800 ? 'fromSummary' : 'continue');
  if (ai.planChapterId !== c.id) {
    ai.plan = c.writingPlan || '';
    ai.planError = '';
    ai.planCached = false;
    ai.rehearsalScript = '';
    ai.rehearseOpponent = '';
    ai.rehearseConflict = '';
    ai.memoryMeta = null;
  }
  ai.open = true;
  // 打开即自动根据总纲与本章简介生成（或命中缓存秒开）本章写作思路
  loadChapterPlan(false);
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
  const prevRehearsal = rehearseRefine && ai.task === 'rehearse' ? ai.result : '';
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
    if (ai.task === 'rehearse') {
      const res = await api.post(`/projects/${store.currentId}/ai/rehearse`, {
        chapterId: c.id,
        opponent: ai.rehearseOpponent.trim(),
        conflictSeed: ai.rehearseConflict.trim(),
        directorNote: ai.instruction.trim(),
        prevScript: prevRehearsal,
        stylePreset: ai.stylePreset,
      });
      ai.result = res.script || '';
      ai.aiFlavor = res.aiFlavor || null;
      ai.engagement = res.engagement || null;
      if (res.memoryMeta) ai.memoryMeta = res.memoryMeta;
      if (ai.result) ai.planExpanded = false;
      const u = res.usage || {};
      const flavorTxt = ai.aiFlavor ? ` · 活人感 ${ai.aiFlavor.score}分` : '';
      const engTxt = ai.engagement ? ` · 趣味 ${ai.engagement.score}分` : '';
      ai.meta = `🎭 排演完成 · ${fmtNum(countWords(ai.result))} 字${flavorTxt}${engTxt} · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
      if (!ai.result) ai.error = 'AI 排演返回为空，请重试';
      return;
    }

    const res = await api.post(`/projects/${store.currentId}/ai/write`, {
      chapterId: c.id,
      task: ai.task,
      writeMode: ai.task === 'fromSummary' ? ai.writeMode : undefined,
      stylePreset: ai.stylePreset,
      rehearsalScript: ai.rehearsalScript.trim() || undefined,
      instruction: ai.instruction.trim(),
      writingPlan: ai.plan.trim(),
      targetWords: ai.targetWords || (ai.task === 'fromSummary' ? 2800 : 1200),
      withLibrary: ai.withLibrary,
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
    if (ai.result) ai.planExpanded = false; // 生成正文后自动折叠脚本，方便审阅正文
    const u = res.usage || {};
    const gateTxt = ai.review && ai.review.score != null
      ? ` · 门禁 ${ai.review.score}分${ai.review.repaired ? '（已自动修稿）' : ai.review.passed ? '（通过）' : '（有待修项）'}`
      : '';
    const flavorTxt = ai.aiFlavor ? ` · 活人感 ${ai.aiFlavor.score}分` : '';
    const engTxt = ai.engagement ? ` · 趣味 ${ai.engagement.score}分` : '';
    const modeLabel = res.writeMode === 'singlePass' ? ' · 单遍' : res.scenes ? ` · ${res.scenes === 2 ? '两幕连贯' : '分 ' + res.scenes + ' 场'}` : '';
    ai.meta = `模型 ${res.model || 'deepseek'} · 生成 ${fmtNum(countWords(ai.result))} 字${modeLabel}${flavorTxt}${engTxt}${gateTxt} · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
    if (!ai.result) ai.error = 'AI 没有返回内容，请重试';
  } catch (e) {
    ai.error = e.message || '生成失败';
  } finally {
    ai.loading = false;
  }
}

function writeWithRehearsal() {
  if (!ai.result.trim()) return;
  ai.rehearsalScript = ai.result.trim();
  ai.task = 'fromSummary';
  ai.targetWords = 2800;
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
  { label: '🔥 诊断AI味与枯燥点', text: '别客气，直接按体检报告和主编眼光指出本章哪里一股AI味（碎片回车、自问自答、捧哏对白、文艺金句结尾）和哪里读着无聊，给具体怎么改活的方案。' },
  { label: '🎭 改活对白与反差笑点', text: '把当前段落/章节里平淡或捧哏式的对话彻底改活：给配角加上私心和小动作，加一两处晚明市井损话或冷幽默反差，直接给修改稿。' },
  { label: '对照全库核查设定', text: '请对照数据库里的大纲、人物库、世界观、时间线和伏笔台，检查当前章节有没有人物口吻、史实年份或设定冲突。' },
  { label: '讨论下一步怎么写', text: '结合本章细纲、全库伏笔和下一章预告，讨论一下接下来怎么推进更有冲突和翻页欲，给 2—3 个具体方案。' },
  { label: '强化动作与活钩子', text: '把当前内容里的平淡叙述或文艺金句结尾改成具体动作、烟火物件细节和带悬念的活钩子，直接给出修改稿。' },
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

/* ---------- 章节统一同步（写完一章后：人物库 / 时间线 / 摘要 / 大纲影响 一次同步） ---------- */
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

        <div class="summary-box">
          <div class="summary-head">
            <label>本章细纲 · outline（写前蓝图：本章必须演完的事件、目标、数字与章末钩子；进入写作包驱动 AI 生成，写完请勿覆盖）</label>
          </div>
          <textarea
            class="chapter-summary"
            placeholder="例：崔源在周记后堂一盏茶扒穿三处黑账，反提预支二两五钱与独掌船账权，章末落在三天奔七宝买棺…"
            :value="ch.outline || ''"
            @input="onOutlineInput"
          ></textarea>
        </div>

        <div class="summary-box">
          <div class="summary-head">
            <label>本章摘要 · summary（写后梗概：实际写成了什么、关键转折与局面变化；供记忆、审计、导出与时间线使用）</label>
            <button
              class="btn btn-sm btn-ai"
              :disabled="aiSummaryBusy || !ch.content.trim()"
              :title="ch.content.trim() ? '用 DeepSeek 根据本章正文提炼摘要，只写 summary，不动 outline' : '本章还没有正文'"
              @click="aiSummarize"
            >
              {{ aiSummaryBusy ? '提炼中…' : '✦ AI 提炼摘要' }}
            </button>
          </div>
          <textarea
            class="chapter-summary"
            placeholder="例：崔源当众算死红棺复利，逼退铁锤并记入黑账簿；章末背钱默奔赴河埠头…"
            :value="ch.summary || ''"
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
            <span
              v-for="s in dbSources"
              :key="s.k"
              class="db-chip"
              :title="s.k === '大纲/资料' ? (ai.withLibrary ? '全量模式：已带入全部约 11 万字总纲与资料原文' : '智能关联（默认）：已自动按当前章提取总纲所属卷/阶段/单元切片 + 最相关的资料库考据') : ''"
            >
              {{ s.k }} {{ s.n }}<template v-if="s.k === '大纲/资料'"> · {{ ai.withLibrary ? '全量' : '智能关联' }}</template>
            </span>
          </div>

          <!-- 三层分层长记忆与 BM25 跨章原文召回状态条 -->
          <div v-if="ai.memoryMeta" class="db-strip" style="margin-top: -4px; opacity: 0.92">
            <span class="db-strip-tag" style="color: var(--cyan)">🧠 长记忆召回</span>
            <span
              v-if="ai.memoryMeta.budget"
              class="db-chip pack-chip"
              role="button"
              tabindex="0"
              :title="'点击预览本章章节数据包（与喂给 AI 的是同一份；预算上限 ' + ai.memoryMeta.budget.limit + ' 字，超预算才降级）'"
              @click="openPack"
              @keydown.enter.prevent="openPack"
            >▤ 写作包 {{ ai.memoryMeta.budget.chars }} 字 · 预览</span>
            <span class="db-chip">近景 {{ ai.memoryMeta.recentCount || 0 }} 章</span>
            <span class="db-chip">中程 {{ ai.memoryMeta.rollingCount || 0 }} 章</span>
            <span v-if="ai.memoryMeta.milestonesCount" class="db-chip">里程碑 {{ ai.memoryMeta.milestonesCount }}</span>
            <span v-if="ai.memoryMeta.hasLedger" class="db-chip">时序实体账本 ✓</span>
            <span v-if="ai.memoryMeta.returningCount" class="db-chip">隔章回忆卡 {{ ai.memoryMeta.returningCount }} 人</span>
            <span
              v-for="r in (ai.memoryMeta.recalled || []).slice(0, 4)"
              :key="r.chapterId"
              class="db-chip"
              :title="'BM25 自动召回原段（' + r.chapterTitle + '）：' + r.preview"
            >
              召回 {{ r.chapterTitle }}
            </span>
          </div>

          <!-- 自动生成的本章戏剧分镜脚本（依据总纲 + 本章细纲 + 全库资料） -->
          <div class="ai-plan-box">
            <div class="ai-plan-head">
              <span class="ap-title">📋 本章戏剧分镜脚本（核心读点 / 开篇第一拍 / 两幕博弈 / 章末活钩子）</span>
              <span v-if="ai.planLoading" class="ap-tag loading">生成中…</span>
              <span v-else-if="ai.plan && ai.planCached" class="ap-tag cached">已缓存</span>
              <span v-else-if="ai.plan" class="ap-tag">已生成 · 可直接修改</span>
              <div class="ap-actions">
                <button
                  class="btn btn-sm"
                  :disabled="ai.planLoading || ai.loading"
                  title="结合最新细纲、上章结尾和下方补充要求重新生成戏剧脚本"
                  @click="loadChapterPlan(true)"
                >
                  {{ ai.planLoading ? '生成中…' : '↻ 重新生成脚本' }}
                </button>
                <button v-if="ai.plan" class="btn btn-sm" @click="copyDiscussText(ai.plan)">复制</button>
                <button class="btn btn-sm" @click="ai.planExpanded = !ai.planExpanded">
                  {{ ai.planExpanded ? '收起' : '展开' }}
                </button>
              </div>
            </div>
            <div v-if="ai.planLoading" class="ai-loading" style="padding: 8px 2px">
              <div class="loader"></div>
              <span>正在梳理本章细纲、上一章结尾与人物私心，生成高能戏剧分镜脚本…</span>
            </div>
            <div v-else-if="ai.planError" class="ai-error">⚠ {{ ai.planError }}</div>
            <textarea
              v-else-if="ai.planExpanded"
              v-model="ai.plan"
              class="ai-plan-edit"
              rows="7"
              spellcheck="false"
              placeholder="本章戏剧分镜脚本将自动显示在这里（核心读点 / 开篇第一拍 / 硬事实 / 上下两幕博弈 / 章末活钩子），可直接增删改；下方生成正文会严格按它执行…"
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

          <div v-if="ai.task === 'fromSummary'" class="ai-task-row" style="align-items: center; margin-top: -2px">
            <span class="hint">写作节奏：</span>
            <button
              v-for="m in WRITE_MODES"
              :key="m.k"
              class="wc-pill"
              :class="{ active: ai.writeMode === m.k }"
              :disabled="ai.loading"
              :title="m.tip"
              @click="ai.writeMode = m.k"
            >
              {{ m.label }}
            </button>
          </div>

          <div v-if="['fromSummary', 'rehearse', 'dramatize', 'continue', 'polish'].includes(ai.task)" class="ai-task-row" style="align-items: center; margin-top: -2px">
            <span class="hint">文风策略：</span>
            <button
              v-for="sp in STYLE_PRESETS"
              :key="sp.k"
              class="wc-pill"
              :class="{ active: ai.stylePreset === sp.k }"
              :disabled="ai.loading"
              :title="sp.tip"
              @click="ai.stylePreset = sp.k"
            >
              {{ sp.label }}
            </button>
          </div>

          <div v-if="ai.rehearsalScript && ai.task !== 'rehearse'" class="db-strip" style="margin-top: -2px; border-color: rgba(62, 230, 255, 0.35)">
            <span class="db-strip-tag" style="color: var(--cyan)">🎭 已挂接排演对手戏（{{ fmtNum(countWords(ai.rehearsalScript)) }} 字）</span>
            <span class="hint">写整章/续写将自动融入其中的对白火花与人物私心</span>
            <button class="link-btn" style="margin-left: auto" @click="ai.rehearsalScript = ''">取消挂接</button>
          </div>

          <div v-if="ai.task === 'rehearse'" style="display: grid; grid-template-columns: 1fr 2fr; gap: 8px">
            <input
              v-model="ai.rehearseOpponent"
              class="inp"
              :disabled="ai.loading"
              placeholder="对手/配角（可留空，自动从本章细纲挑）如：刘疤脸、瘦猴"
            />
            <input
              v-model="ai.rehearseConflict"
              class="inp"
              :disabled="ai.loading"
              placeholder="冲突引子（可留空）如：崔源拿死人卯册逼问，刘疤脸装傻并搬出管事压人"
            />
          </div>

          <div class="hint" style="margin-top: -4px">
            <template v-if="ai.task === 'fromSummary'">
              将依据<b>戏剧脚本 + 本章细纲 + 三层长记忆与跨章原文召回 + 标杆名场面切片</b>，以<b>{{ WRITE_MODES.find((x) => x.k === ai.writeMode)?.label }}</b>写出约 <b>{{ ai.targetWords }} 字</b>完整章节。
            </template>
            <template v-else-if="ai.task === 'rehearse'">
              <b>先演对手戏再写章（破除木头配角与无聊流水账的终极解法）</b>：让对手/配角带着自己的私心、油滑或靠山和主角正面过招 600—950 字；排满意后可一键「✦ 带着这场排演写整章」！
            </template>
            <template v-else-if="ai.task === 'dramatize'">
              <b>专治已有草稿“AI味重、没阅读兴趣”</b>：保留全部事件与硬数字，合并碎片回车、斩断旁白自问自答、清掉副词泡沫与翻译腔，把捧哏问答改活成带私心与冷幽默反差的交锋，换上硬核活钩子！
            </template>
            <template v-else-if="ai.task === 'continue'">
              将承接本章已有正文，按上方脚本演透下一幕大戏（约 <b>{{ ai.targetWords }} 字</b>）。
            </template>
            <template v-else-if="ai.task === 'polish'">本次：精细润色本章全文，消掉扫描出的 AI 味病灶，保留土味比喻与烟火质感，不改情节与字数量级。</template>
            <template v-else-if="ai.task === 'check'">本次：对照全库资料输出深层 AI 味、枯燥点与一致性毒舌体检报告（不改正文）。</template>
            <template v-else>本次：按你的自由指令结合全库资料与脚本协助。</template>
          </div>

          <textarea
            v-model="ai.instruction"
            class="inp"
            rows="2"
            :disabled="ai.loading"
            placeholder="补充要求（可留空，修改思路或写正文都会优先遵守）：如「主角刚醒来要经历一番适应不要太突兀，不要无病呻吟的AI感叹和强行钩子」"
          ></textarea>

          <label class="toggle" style="padding-left: 0">
            <input type="checkbox" v-model="ai.autoReview" :disabled="ai.loading || ai.planLoading" />
            <span class="tk"></span>
            <span class="tt">
              <b>写后自动审稿门禁 + 外科修稿（推荐开启）</b>
              <small>生成后自动用低温度审校逻辑矛盾、算错数字、牛头不对马嘴对白、AI 套话与重复动作，发现硬伤自动修稿</small>
            </span>
          </label>

          <label class="toggle" style="padding-left: 0">
            <input type="checkbox" v-model="ai.withLibrary" :disabled="ai.loading || ai.planLoading" />
            <span class="tk"></span>
            <span class="tt">
              <b>附带全库原文（默认智能关联；开启才把全部约 11 万字总纲与资料全文塞入）</b>
              <small>关闭时用精准「章节写作包」（自动提取总纲当前卷/阶段/单元切片 + 相关资料考据 + 本章细纲 + 上章快照与结尾 + 出场人物卡），既不丢主线又不稀释注意力</small>
            </span>
          </label>

          <!-- 本章结构化事实快照（JSON Fact Sheet） -->
          <div class="ai-snap-box">
            <div class="ai-plan-head">
              <span class="ap-title">🗂 本章事实快照（JSON Fact Sheet · 下一章硬约束）</span>
              <span v-if="ch.stateSnapshot" class="ap-tag cached">已记录</span>
              <span v-else class="ap-tag">尚未提取</span>
              <div class="ap-actions">
                <button class="btn btn-sm" :disabled="ai.snapBusy || !(ch.content || '').trim()" @click="refreshSnapshot(true)">
                  {{ ai.snapBusy ? '提取中…' : ch.stateSnapshot ? '↻ 更新快照' : '✦ 提取快照' }}
                </button>
                <button v-if="ch.stateSnapshot" class="btn btn-sm" @click="ai.snapExpanded = !ai.snapExpanded">
                  {{ ai.snapExpanded ? '收起' : '查看' }}
                </button>
              </div>
            </div>
            <div v-if="ai.snapExpanded && ch.stateSnapshot" class="ai-snap-grid">
              <div v-if="ch.stateSnapshot.time"><b>结束时间：</b>{{ ch.stateSnapshot.time }}</div>
              <div v-if="ch.stateSnapshot.location"><b>结束地点：</b>{{ ch.stateSnapshot.location }}</div>
              <div v-if="ch.stateSnapshot.cashOnHand"><b>手头银钱：</b>{{ ch.stateSnapshot.cashOnHand }}</div>
              <div v-if="ch.stateSnapshot.summaryDelta" class="full"><b>局面变化：</b>{{ ch.stateSnapshot.summaryDelta }}</div>
              <div v-if="ch.stateSnapshot.debts && ch.stateSnapshot.debts.length" class="full"><b>债务期限：</b>{{ ch.stateSnapshot.debts.join('；') }}</div>
              <div v-if="ch.stateSnapshot.keyItems && ch.stateSnapshot.keyItems.length" class="full"><b>关键物件：</b>{{ ch.stateSnapshot.keyItems.join('；') }}</div>
              <div v-if="ch.stateSnapshot.openCommitments && ch.stateSnapshot.openCommitments.length" class="full"><b>未结约定：</b>{{ ch.stateSnapshot.openCommitments.join('；') }}</div>
            </div>
          </div>

          <div class="ai-result-actions">
            <button class="btn btn-neon" :disabled="ai.loading || ai.planLoading || ai.reviewBusy || ai.crossAuditBusy" @click="runAi(false)">
              <template v-if="ai.planLoading">等待脚本生成…</template>
              <template v-else-if="ai.loading">{{ ai.task === 'rehearse' ? '对手戏排演中…' : '精写与双维门禁中…' }}</template>
              <template v-else-if="ai.result && ai.task === 'rehearse'">↻ 重新排演</template>
              <template v-else-if="ai.result">重新生成</template>
              <template v-else-if="ai.task === 'fromSummary'">✦ 按脚本写整章（约 {{ ai.targetWords }} 字）</template>
              <template v-else-if="ai.task === 'rehearse'">🎭 开演活人对手戏（600—950 字）</template>
              <template v-else-if="ai.task === 'dramatize'">🔥 脱AI腔 + 注入活气重塑本章</template>
              <template v-else-if="ai.task === 'continue'">✦ 按脚本续写（约 {{ ai.targetWords }} 字）</template>
              <template v-else>开始生成</template>
            </button>
            <button
              v-if="ai.task === 'rehearse' && ai.result"
              class="btn btn-ai"
              :disabled="ai.loading"
              title="按上方补充要求（导演微调）继续打磨这场排演"
              @click="runAi(true)"
            >
              🎬 按导演要求再排一轮
            </button>
            <button
              v-if="ai.task === 'rehearse' && ai.result"
              class="btn btn-neon"
              :disabled="ai.loading"
              title="把这场排演作为核心火花锚点，自动融进完整 2800 字章节"
              @click="writeWithRehearsal"
            >
              ✦ 带着这场排演写整章
            </button>
            <button class="btn btn-ai" :disabled="ai.loading || ai.reviewBusy || ai.crossAuditBusy || !(ai.result || (ch.content || '').trim())" @click="runBodyReview(false)">
              {{ ai.reviewBusy ? '审校中…' : '🛡 独立审稿门禁' }}
            </button>
            <button
              class="btn"
              :disabled="ai.loading || ai.reviewBusy || ai.crossAuditBusy || !(ai.result || (ch.content || '').trim())"
              title="对照全书时序实体账本 + BM25 跨章原文召回 + 伏笔台，专抓物品瞬移、认知穿帮、银钱/伤势前后矛盾"
              @click="runCrossAudit"
            >
              {{ ai.crossAuditBusy ? '跨章互审中…' : '🔍 跨章事实互审' }}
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
            <span>DeepSeek 正在按戏剧脚本写作并执行活人感 / 趣味度 / 逻辑三轨门禁…</span>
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
            :title="'大剧情资料块（设定 / 总纲切片 / 考据 / 伏笔 / 时间线 / 硬事实记忆）每 ' + ai.packData.cache.refreshEvery + ' 章重建一次；人物 / 设定 / 资料库 / 记忆 / 伏笔一改就立刻重建'"
          >全局资料{{ ai.packData.cache.globalHit ? '缓存命中' : '本桶重建' }} · 第 {{ ai.packData.cache.rangeFrom }}—{{ ai.packData.cache.rangeTo }} 章</span>
          <span
            v-if="ai.packData.cache"
            class="db-chip"
            :class="{ 'pack-hit': ai.packData.cache.globalHit }"
            :title="'大剧情资料块（设定 / 总纲切片 / 考据 / 伏笔 / 时间线 / 硬事实记忆）每 ' + ai.packData.cache.refreshEvery + ' 章重建一次；人物 / 设定 / 资料库 / 记忆 / 伏笔一改就立刻重建'"
          >全局资料{{ ai.packData.cache.globalHit ? '缓存命中' : '本桶重建' }} · 第 {{ ai.packData.cache.rangeFrom }}—{{ ai.packData.cache.rangeTo }} 章</span>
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
              <label>姓名<span class="req">*</span><input v-model="charDlg.f.name" placeholder="如：王更夫" /></label>
              <label>字号 / 别称<input v-model="charDlg.f.alias" placeholder="可空" /></label>
              <label>身份 / 职业<input v-model="charDlg.f.role" placeholder="如：吴淞口更夫" /></label>
              <label>阵营 / 归属<input v-model="charDlg.f.camp" placeholder="如：松江府市井" /></label>
              <label>状态
                <select v-model="charDlg.f.status">
                  <option v-for="s in ['在场', '离场', '死亡']" :key="s" :value="s">{{ s }}</option>
                </select>
              </label>
              <label>年龄<input v-model="charDlg.f.age" placeholder="如：40" /></label>
              <label>首次出场<input v-model="charDlg.f.firstChapter" placeholder="如：第1章 遗物" /></label>
              <label>标签<input v-model="charDlg.f.tags" placeholder="逗号分隔，如：路人,松江" /></label>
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
