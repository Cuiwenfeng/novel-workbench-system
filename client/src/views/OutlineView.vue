<script setup>
import { computed, reactive, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { parseOutline } from '../outlineParser.js';
import { fmtNum, countWords, copyText, truncate } from '../utils.js';

const store = useAppStore();
const router = useRouter();

/* ---------------- 大纲资料：取分类「大纲」里结构最完整（含「第X编」）且最长的一条作为总纲 ---------------- */
const outlineLibs = computed(() => store.library.filter((x) => x.category === '大纲'));
const mainItem = computed(() => {
  const withStruct = outlineLibs.value.filter((x) => /第[一二三四五六七八九十]+编/.test(x.excerpt || ''));
  const pool = withStruct.length ? withStruct : outlineLibs.value;
  return pool.slice().sort((a, b) => (b.excerpt || '').length - (a.excerpt || '').length)[0] || null;
});
const otherItems = computed(() => outlineLibs.value.filter((x) => !mainItem.value || x.id !== mainItem.value.id));
const doc = computed(() => (mainItem.value ? parseOutline(mainItem.value.excerpt || '') : null));

/* ---------------- 真实写作进度数据联动 ---------------- */
const projectTitle = computed(() => (store.project && store.project.title) || (doc.value && doc.value.cover.bookName) || '未命名作品');
const writtenChapters = computed(() => store.chapters.filter((c) => countWords(c.content) > 0).length);
const doneChapters = computed(() => store.chapters.filter((c) => c.status === '定稿').length);
const targetWords = computed(() => (store.project && Number(store.project.targetWords)) || 200000);
const wordPct = computed(() => Math.min(100, Math.round((store.totalWords / Math.max(1, targetWords.value)) * 1000) / 10));

// 系统里已建的章节（按「第N章」映射）
const sysChaptersByNo = computed(() => {
  const map = new Map();
  for (const c of store.chapters) {
    const m = String(c.title || '').match(/^第\s*(\d+)\s*章/);
    if (m) map.set(Number(m[1]), c);
  }
  return map;
});

// 系统中超出总纲前 30 章的新建章节（如通过 AI 续推建立的第 31 章+）
const extraSysChapters = computed(() => {
  const outlinedNos = new Set((doc.value ? doc.value.firstChapters : []).map((c) => c.no));
  const out = [];
  for (const c of store.chapters) {
    const m = String(c.title || '').match(/^第\s*(\d+)\s*章\s*(.*)$/);
    const no = m ? Number(m[1]) : 0;
    if (no > 0 && !outlinedNos.has(no)) {
      out.push({ no, title: (m[2] || c.title).trim(), sys: c, isExtra: true, blocks: [] });
    }
  }
  return out.sort((a, b) => a.no - b.no);
});

/* ---------------- 顶部 4 标签导航与交互状态 ---------------- */
const activeTab = ref('chapters'); // 'chapters' | 'volumes' | 'fulltext' | 'others'
const openVol = ref(1);
const selCh = ref(1);
const activePartNo = ref(1);
const showGuide = ref(false);
const chQuery = ref('');
const chStatusFilter = ref('all'); // 'all' | 'written' | 'unwritten' | 'done'
const partQuery = ref('');
const openOther = ref({});

watch(
  doc,
  (d) => {
    if (!d) return;
    if (!d.firstChapters.length && d.volumes.length) activeTab.value = 'volumes';
    else if (!d.firstChapters.length && !d.volumes.length && d.parts.length) activeTab.value = 'fulltext';
    if (d.volumes.length && !d.volumes.some((v) => v.index === openVol.value)) {
      openVol.value = d.volumes[0].index;
    }
    if (d.firstChapters.length && !d.firstChapters.some((c) => c.no === selCh.value)) {
      selCh.value = d.firstChapters[0].no;
    }
    if (d.parts.length && !d.parts.some((p) => p.no === activePartNo.value)) {
      activePartNo.value = d.parts[0].no;
    }
  },
  { immediate: true }
);

const activeVolume = computed(() => {
  if (!doc.value || !doc.value.volumes.length) return null;
  return doc.value.volumes.find((v) => v.index === openVol.value) || doc.value.volumes[0];
});

// 从补充大纲「代价设计」里自动提取当前卷的「赢了但输了」代价摘要
const activeVolumeCost = computed(() => {
  const v = activeVolume.value;
  if (!v) return '';
  const costItem = otherItems.value.find((it) => /代价|赢了但输了/.test(it.title || ''));
  if (!costItem || !costItem.excerpt) return '';
  const lines = String(costItem.excerpt).split('\n').map((s) => s.trim()).filter(Boolean);
  const hit = lines.find((l) => l.includes(v.name) || l.includes(v.title));
  return hit || '';
});

const allChapterEntries = computed(() => {
  const base = (doc.value ? doc.value.firstChapters : []).map((c) => ({
    ...c,
    sys: sysChaptersByNo.value.get(c.no) || null,
    isExtra: false,
  }));
  return [...base, ...extraSysChapters.value];
});

function matchChapterFilter(c) {
  const wc = c.sys ? countWords(c.sys.content) : 0;
  if (chStatusFilter.value === 'written' && wc === 0) return false;
  if (chStatusFilter.value === 'unwritten' && wc > 0) return false;
  if (chStatusFilter.value === 'done' && (!c.sys || c.sys.status !== '定稿')) return false;
  const q = chQuery.value.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    `第${c.no}章`,
    c.title,
    c.sys ? c.sys.summary : '',
    ...(c.blocks || []).map((b) => b.v),
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

const filteredGroups = computed(() => {
  const d = doc.value;
  if (!d) return [];
  const groups = d.chapterGroups.length
    ? d.chapterGroups.map((g) => ({
        ...g,
        items: allChapterEntries.value.filter((c) => !c.isExtra && c.no >= g.from && c.no <= g.to && matchChapterFilter(c)),
      }))
    : [{ name: '分章细纲', from: 1, to: 999, summary: '', mood: '', items: allChapterEntries.value.filter((c) => !c.isExtra && matchChapterFilter(c)) }];
  const extras = extraSysChapters.value.filter(matchChapterFilter);
  if (extras.length) {
    groups.push({
      name: '后续新增章节（写作台已建）',
      from: extras[0].no,
      to: extras[extras.length - 1].no,
      summary: '在总纲 30 章之后续建的章节',
      mood: '',
      items: extras,
    });
  }
  return groups.filter((g) => g.items.length > 0);
});

const selChapter = computed(() => {
  return allChapterEntries.value.find((c) => c.no === selCh.value) || allChapterEntries.value[0] || null;
});

const activePart = computed(() => {
  if (!doc.value || !doc.value.parts.length) return null;
  return doc.value.parts.find((p) => p.no === activePartNo.value) || doc.value.parts[0];
});

const filteredPartSections = computed(() => {
  const p = activePart.value;
  if (!p) return [];
  const q = partQuery.value.trim().toLowerCase();
  if (!q) return p.sections;
  return p.sections.filter((s) => {
    const hay = (s.num + ' ' + s.title + ' ' + (s.lines || []).join(' ')).toLowerCase();
    return hay.includes(q);
  });
});

/* ---------------- 写作台跳转 / 建章 / 同步摘要 ---------------- */
function chapterDetailToText(c) {
  if (!c) return '';
  if (c.blocks && c.blocks.length) {
    return c.blocks.map((b) => `${b.k}：${b.v}`).join('\n');
  }
  return (c.sys && c.sys.summary) || '';
}

async function goWrite(entry) {
  if (!entry) return;
  if (entry.sys) {
    store.activeChapterId = entry.sys.id;
    store.ctx.chapterId = entry.sys.id;
    router.push('/writing');
    return;
  }
  try {
    const created = await api.post(`/projects/${store.currentId}/chapters`, {
      title: `第${entry.no}章 ${entry.title}`,
      status: '草稿',
      summary: chapterDetailToText(entry),
    });
    await store.reload('chapters');
    store.activeChapterId = created.id;
    store.ctx.chapterId = created.id;
    store.toast(`已创建「${created.title}」并同步细纲`);
    router.push('/writing');
  } catch (e) {
    store.toast('创建章节失败：' + e.message, 'err');
  }
}

async function syncSummaryToChapter(entry, customSummary) {
  if (!entry) return;
  const text = String(customSummary !== undefined ? customSummary : chapterDetailToText(entry)).trim();
  if (!text) return;
  try {
    if (entry.sys) {
      await api.patch(`/projects/${store.currentId}/chapters/${entry.sys.id}`, { summary: text });
      await store.reload('chapters');
      store.toast(`已同步更新「${entry.sys.title}」的写作台摘要`);
    } else {
      await api.post(`/projects/${store.currentId}/chapters`, {
        title: `第${entry.no}章 ${entry.title}`,
        status: '草稿',
        summary: text,
      });
      await store.reload('chapters');
      store.toast(`已新建「第${entry.no}章 ${entry.title}」并写入摘要`);
    }
  } catch (e) {
    store.toast('同步摘要失败：' + e.message, 'err');
  }
}

/* ---------------- 文本 → 渲染块 ---------------- */
function groupLines(lines) {
  const out = [];
  let tight = null;
  const isShort = (l) => l.length > 0 && l.length <= 24 && !/[。；：:]/.test(l) && !/^[·•]/.test(l) && !/^\d+\.\s/.test(l);
  for (const raw of lines || []) {
    const l = String(raw || '').trim();
    if (!l) {
      tight = null;
      continue;
    }
    if (l.startsWith('· ') || /^\d+\.\s/.test(l)) {
      tight = null;
      out.push({ t: 'li', v: l });
      continue;
    }
    if (isShort(l)) {
      if (!tight) {
        tight = { t: 'tight', items: [] };
        out.push(tight);
      }
      tight.items.push(l);
    } else {
      tight = null;
      out.push({ t: 'p', v: l });
    }
  }
  return out.map((b) => (b.t === 'tight' && b.items.length < 4 ? { t: 'ps', items: b.items } : b));
}

const dotClass = (c) => {
  if (!c || !c.sys) return 'st-none';
  if (c.sys.status === '定稿') return 'st-done';
  if (countWords(c.sys.content) > 0 || c.sys.status === '修订') return 'st-revise';
  return 'st-draft';
};

/* ---------------- AI 辅助功能（4 大场景，全库串联） ---------------- */
// 1) AI 总纲诊断弹窗
const diag = reactive({ open: false, loading: false, instruction: '', content: '', error: '', meta: '' });
async function runDiagnose() {
  if (diag.loading || !store.currentId) return;
  diag.open = true;
  diag.loading = true;
  diag.error = '';
  try {
    const res = await api.post(`/projects/${store.currentId}/ai/outline`, {
      mode: 'diagnose',
      instruction: diag.instruction.trim(),
      withLibrary: true,
    });
    diag.content = res.content || '';
    const u = res.usage || {};
    diag.meta = `全库上下文 ${fmtNum(res.contextWords || 0)} 字 · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
  } catch (e) {
    diag.error = e.message || '总纲诊断失败';
  } finally {
    diag.loading = false;
  }
}

// 2) 单章细纲 AI 优化 & 生成本章写作思路
const chAi = reactive({
  chapterNo: null,
  mode: '', // 'refine' | 'plan'
  loading: false,
  instruction: '',
  analysis: '',
  outlineText: '',
  summaryDraft: '',
  planText: '',
  error: '',
  meta: '',
});

watch(
  () => selChapter.value && selChapter.value.no,
  (no) => {
    if (chAi.chapterNo !== no) {
      chAi.chapterNo = no;
      chAi.mode = '';
      chAi.analysis = '';
      chAi.outlineText = '';
      chAi.summaryDraft = '';
      chAi.planText = '';
      chAi.error = '';
      chAi.meta = '';
    }
  }
);

async function runRefineChapter() {
  const c = selChapter.value;
  if (!c || chAi.loading) return;
  chAi.chapterNo = c.no;
  chAi.mode = 'refine';
  chAi.loading = true;
  chAi.error = '';
  chAi.analysis = '';
  chAi.outlineText = '';
  chAi.summaryDraft = '';
  try {
    const res = await api.post(`/projects/${store.currentId}/ai/outline`, {
      mode: 'refineChapter',
      chapterNo: c.no,
      chapterTitle: c.title,
      chapterDetail: chapterDetailToText(c),
      instruction: chAi.instruction.trim(),
      withLibrary: true,
    });
    const d = res.data || {};
    chAi.analysis = d.analysis || '';
    chAi.outlineText = d.outlineText || '';
    chAi.summaryDraft = d.summaryDraft || '';
    const u = res.usage || {};
    chAi.meta = `全库串联 ${fmtNum(res.contextWords || 0)} 字 · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
  } catch (e) {
    chAi.error = e.message || '细纲优化失败';
  } finally {
    chAi.loading = false;
  }
}

async function runChapterPlanFromOutline() {
  const c = selChapter.value;
  if (!c || chAi.loading) return;
  chAi.chapterNo = c.no;
  chAi.mode = 'plan';
  chAi.loading = true;
  chAi.error = '';
  chAi.planText = '';
  try {
    let sysId = c.sys ? c.sys.id : null;
    if (!sysId) {
      const created = await api.post(`/projects/${store.currentId}/chapters`, {
        title: `第${c.no}章 ${c.title}`,
        status: '草稿',
        summary: chapterDetailToText(c),
      });
      await store.reload('chapters');
      sysId = created.id;
    }
    const res = await api.post(`/projects/${store.currentId}/ai/plan`, {
      chapterId: sysId,
      force: !!chAi.instruction.trim(),
      instruction: chAi.instruction.trim(),
      withLibrary: true,
    });
    chAi.planText = res.plan || '';
    chAi.meta = res.cached ? '已命中写作思路缓存（去写作台秒开）' : '已生成并缓存到本章，去写作台可直接按此思路写 2500—3000 字';
  } catch (e) {
    chAi.error = e.message || '生成写作思路失败';
  } finally {
    chAi.loading = false;
  }
}

// 3) AI 续推后续新章细纲（第 31 章+）弹窗
const nextAi = reactive({
  open: false,
  loading: false,
  count: 3,
  instruction: '',
  overview: '',
  chapters: [],
  error: '',
  meta: '',
});

async function runNextChapters() {
  if (nextAi.loading || !store.currentId) return;
  nextAi.loading = true;
  nextAi.error = '';
  nextAi.overview = '';
  nextAi.chapters = [];
  try {
    const res = await api.post(`/projects/${store.currentId}/ai/outline`, {
      mode: 'nextChapters',
      count: nextAi.count,
      instruction: nextAi.instruction.trim(),
      withLibrary: true,
    });
    const d = res.data || {};
    nextAi.overview = d.overview || '';
    nextAi.chapters = (Array.isArray(d.chapters) ? d.chapters : []).map((x) => ({ ...x, created: false }));
    const u = res.usage || {};
    nextAi.meta = `全库上下文 ${fmtNum(res.contextWords || 0)} 字 · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
  } catch (e) {
    nextAi.error = e.message || '续推章节细纲失败';
  } finally {
    nextAi.loading = false;
  }
}

async function createNextChapter(item) {
  if (!item || item.created) return;
  try {
    await api.post(`/projects/${store.currentId}/chapters`, {
      title: item.title,
      status: '草稿',
      summary: item.summary + (item.notes ? '\n\n【设定提示】' + item.notes : ''),
    });
    item.created = true;
    await store.reload('chapters');
    store.toast(`已创建「${item.title}」到写作台`);
  } catch (e) {
    store.toast('建章失败：' + e.message, 'err');
  }
}

// 4) 分卷 AI 深度拆解
const volAi = reactive({
  volIndex: null,
  loading: false,
  instruction: '',
  content: '',
  error: '',
  meta: '',
  saving: false,
});

watch(openVol, (v) => {
  if (volAi.volIndex !== v) {
    volAi.volIndex = v;
    volAi.content = '';
    volAi.error = '';
    volAi.meta = '';
  }
});

async function runVolumeBreakdown() {
  const v = activeVolume.value;
  if (!v || volAi.loading) return;
  volAi.volIndex = v.index;
  volAi.loading = true;
  volAi.error = '';
  volAi.content = '';
  try {
    const vText = [
      `${v.name} ${v.title}（${v.from}—${v.to}）`,
      v.oneLine ? `一句话：${v.oneLine}` : '',
      v.space ? `空间：${v.space}` : '',
      ...v.sections.map((s) => `${s.num} ${s.title}\n${(s.lines || []).join('\n')}`),
    ]
      .filter(Boolean)
      .join('\n\n');
    const res = await api.post(`/projects/${store.currentId}/ai/outline`, {
      mode: 'volumeBreakdown',
      volumeIndex: v.index,
      volumeTitle: `${v.name} · ${v.title}（${v.from}—${v.to}）`,
      volumeText: vText,
      instruction: volAi.instruction.trim(),
      withLibrary: true,
    });
    volAi.content = res.content || '';
    const u = res.usage || {};
    volAi.meta = `全库串联 ${fmtNum(res.contextWords || 0)} 字 · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
  } catch (e) {
    volAi.error = e.message || '分卷拆解失败';
  } finally {
    volAi.loading = false;
  }
}

async function saveVolumeBreakdownToLibrary() {
  const v = activeVolume.value;
  if (!v || !volAi.content.trim() || volAi.saving) return;
  volAi.saving = true;
  try {
    await api.post(`/projects/${store.currentId}/library`, {
      title: `${v.name}《${v.title}》AI 分卷施工拆解`,
      category: '大纲',
      source: '大纲页 AI 拆解',
      tags: `${v.name}, 分卷拆解, AI辅助`,
      excerpt: volAi.content.trim(),
      note: `基于全库总纲与史实年表生成的${v.name}阶段与伏笔拆解`,
    });
    await store.reload('library');
    store.toast('已保存到「补充大纲资料」与资料库');
  } catch (e) {
    store.toast('保存失败：' + e.message, 'err');
  } finally {
    volAi.saving = false;
  }
}

/* ---------------- 编辑原文（全屏 + AI 辅助拟写） ---------------- */
const editOpen = ref(false);
const editItem = ref(null);
const editText = ref('');
const saving = ref(false);
const editAi = reactive({ open: false, loading: false, instruction: '', draft: '', error: '' });

function openEdit(item) {
  if (!item) return;
  editItem.value = item;
  editText.value = item.excerpt || '';
  editAi.open = false;
  editAi.draft = '';
  editAi.error = '';
  editOpen.value = true;
}
function closeEdit() {
  if (saving.value || editAi.loading) return;
  editOpen.value = false;
}
async function runEditAssist() {
  if (!editAi.instruction.trim() || editAi.loading) return;
  editAi.loading = true;
  editAi.error = '';
  editAi.draft = '';
  try {
    const res = await api.post(`/projects/${store.currentId}/ai/outline`, {
      mode: 'assistEdit',
      instruction: editAi.instruction.trim(),
      withLibrary: true,
    });
    editAi.draft = res.content || '';
  } catch (e) {
    editAi.error = e.message || 'AI 拟写失败';
  } finally {
    editAi.loading = false;
  }
}
function appendEditDraft() {
  if (!editAi.draft.trim()) return;
  editText.value = editText.value.replace(/\s+$/, '') + '\n\n' + editAi.draft.trim();
  store.toast('已追加到大纲原文末尾，检查后点「保存并重新解析」');
}
async function saveEdit() {
  if (!editItem.value || saving.value) return;
  const v = String(editText.value || '').trim();
  if (!v) {
    store.toast('大纲内容不能为空', 'err');
    return;
  }
  saving.value = true;
  try {
    await api.patch(`/projects/${store.currentId}/library/${editItem.value.id}`, { excerpt: v });
    await store.reload('library');
    store.toast('大纲已保存并重新解析');
    editOpen.value = false;
  } catch (e) {
    store.toast('保存失败：' + (e.message || '未知错误'), 'err');
  } finally {
    saving.value = false;
  }
}

async function copyStr(t) {
  if (!t) return;
  const ok = await copyText(t);
  store.toast(ok ? '已复制到剪贴板' : '复制失败', ok ? 'ok' : 'err');
}

function onKeydown(e) {
  if (e.key === 'Escape') {
    if (editOpen.value) closeEdit();
    else if (diag.open && !diag.loading) diag.open = false;
    else if (nextAi.open && !nextAi.loading) nextAi.open = false;
  }
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <section class="view outline-view">
    <!-- 空状态 -->
    <div v-if="!mainItem" class="empty">
      <div class="em-ico">▦</div>
      <h3>还没有大纲资料</h3>
      <p>去「资料库」上传总纲文档（.docx / .txt / .md，分类选「大纲」），或新建一条「大纲」分类的资料，这里会自动解析成可视图。</p>
      <router-link class="btn btn-neon" to="/library">去资料库</router-link>
    </div>

    <template v-else>
      <!-- 精炼封面头 + 实时写作进度联动 -->
      <div class="ol-hero panel">
        <div class="ol-hero-main">
          <div class="eyebrow">OUTLINE · 创作总纲指挥台 · 全库数据实时联动</div>
          <h1 class="ol-book">
            《{{ projectTitle }}》<span>{{ doc.cover.title || '创作总纲' }}</span>
          </h1>
          <div class="ol-hero-sub">
            <span v-if="doc.cover.period || (store.project && store.project.era)">◷ {{ doc.cover.period || store.project.era }}</span>
            <span v-if="doc.cover.slogan" class="ol-slogan">“{{ doc.cover.slogan }}”</span>
          </div>
          <div class="ol-hero-tags">
            <span v-if="doc.cover.bookName && doc.cover.bookName !== projectTitle" class="badge badge-dim">
              总纲原名：{{ doc.cover.bookName }}
            </span>
            <span v-if="doc.cover.version" class="badge badge-cyan">{{ doc.cover.version }}</span>
            <span v-if="doc.cover.scale" class="badge badge-violet">{{ doc.cover.scale }}</span>
            <span v-if="doc.cover.date" class="badge badge-gold">修订：{{ doc.cover.date }}</span>
          </div>
        </div>

        <div class="ol-hero-side">
          <div class="ol-stat-row">
            <div class="ol-stat">
              <b>{{ doc.stats.volumes || 0 }}</b>
              <small>全书分卷</small>
            </div>
            <div class="ol-stat">
              <b>{{ store.chapters.length }}</b>
              <small>已建章节</small>
            </div>
            <div class="ol-stat accent">
              <b>{{ writtenChapters }}</b>
              <small>已动笔章</small>
            </div>
            <div class="ol-stat">
              <b>{{ fmtNum(store.totalWords) }}</b>
              <small>正文总字数</small>
            </div>
            <div class="ol-stat">
              <b>{{ fmtNum(doc.stats.chars) }}</b>
              <small>总纲字数</small>
            </div>
          </div>

          <div class="ol-prog-wrap">
            <div class="ol-prog-meta">
              <span>本卷进度：{{ fmtNum(store.totalWords) }} / {{ fmtNum(targetWords) }} 字（定稿 {{ doneChapters }} 章）</span>
              <b>{{ wordPct }}%</b>
            </div>
            <div class="ol-prog-bar"><span :style="{ width: Math.max(wordPct, store.totalWords > 0 ? 2 : 0) + '%' }"></span></div>
          </div>

          <div class="ol-hero-actions">
            <button class="btn btn-ai" :disabled="diag.loading" @click="diag.open = true">
              ✦ AI 总纲诊断
            </button>
            <button class="btn" @click="openEdit(mainItem)">✎ 编辑原文</button>
          </div>
        </div>
      </div>

      <!-- 4 标签清晰切换栏 -->
      <div class="ol-tabs panel">
        <button class="ol-tab" :class="{ active: activeTab === 'chapters' }" @click="activeTab = 'chapters'">
          <span>首卷分章细纲</span>
          <small>{{ allChapterEntries.length }}</small>
        </button>
        <button v-if="doc.volumes.length" class="ol-tab" :class="{ active: activeTab === 'volumes' }" @click="activeTab = 'volumes'">
          <span>六卷总览</span>
          <small>{{ doc.volumes.length }} 卷</small>
        </button>
        <button v-if="doc.parts.length" class="ol-tab" :class="{ active: activeTab === 'fulltext' }" @click="activeTab = 'fulltext'">
          <span>总纲全文</span>
          <small>{{ doc.parts.length }} 编 · {{ doc.stats.sections }} 节</small>
        </button>
        <button class="ol-tab" :class="{ active: activeTab === 'others' }" @click="activeTab = 'others'">
          <span>补充大纲资料</span>
          <small>{{ otherItems.length }}</small>
        </button>
      </div>

      <!-- ==================== TAB 1：首卷分章细纲（左右分栏） ==================== -->
      <div v-if="activeTab === 'chapters'" class="ol-tab-body">
        <div class="toolbar panel ol-ch-toolbar">
          <div class="search-box">
            <span class="s-ico">⌕</span>
            <input v-model="chQuery" placeholder="搜索章号、标题、情节或人物…" />
          </div>
          <div class="seg">
            <button :class="{ active: chStatusFilter === 'all' }" @click="chStatusFilter = 'all'">全部 ({{ allChapterEntries.length }})</button>
            <button :class="{ active: chStatusFilter === 'written' }" @click="chStatusFilter = 'written'">已动笔 ({{ writtenChapters }})</button>
            <button :class="{ active: chStatusFilter === 'unwritten' }" @click="chStatusFilter = 'unwritten'">未动笔</button>
            <button :class="{ active: chStatusFilter === 'done' }" @click="chStatusFilter = 'done'">定稿 ({{ doneChapters }})</button>
          </div>
          <div class="spacer"></div>
          <button class="btn btn-ai btn-sm" @click="nextAi.open = true">✦ AI 续推后续章节细纲</button>
        </div>

        <div class="ol-ch-split">
          <!-- 左栏：按节奏分组的紧凑章节列表 -->
          <aside class="ol-ch-rail panel">
            <div v-if="!filteredGroups.length" class="empty" style="margin: 0; padding: 30px 14px">
              <p style="margin: 0">没有匹配的章节</p>
            </div>
            <div v-for="g in filteredGroups" :key="g.name" class="ol-ch-grp">
              <div class="ol-grp-bar">
                <span class="ol-grp-name">{{ g.name }}</span>
                <span class="ol-grp-range">第 {{ g.from }}—{{ g.to }} 章</span>
                <span v-if="g.mood" class="ol-grp-mood">{{ g.mood }}</span>
              </div>
              <div v-if="g.summary" class="ol-grp-desc">{{ g.summary }}</div>
              <button
                v-for="c in g.items"
                :key="c.no"
                class="ol-ch-row"
                :class="{ active: selChapter && selChapter.no === c.no }"
                @click="selCh = c.no"
              >
                <span class="st-dot" :class="dotClass(c)"></span>
                <span class="ocr-no">第{{ c.no }}章</span>
                <span class="ocr-title">{{ c.title }}</span>
                <span class="ocr-wc">
                  <template v-if="c.sys">{{ fmtNum(countWords(c.sys.content)) }} 字</template>
                  <template v-else>未建</template>
                </span>
              </button>
            </div>
          </aside>

          <!-- 右栏：吸顶章节细纲详情 + 写作台联动 + AI 辅助 -->
          <div v-if="selChapter" class="ol-ch-stage panel">
            <div class="ol-stage-head">
              <div>
                <div class="ol-stage-eyebrow">
                  <span class="badge badge-cyan">第 {{ selChapter.no }} 章</span>
                  <span v-if="selChapter.sys" class="badge" :class="countWords(selChapter.sys.content) > 0 ? 'badge-gold' : 'badge-dim'">
                    {{ fmtNum(countWords(selChapter.sys.content)) }} 字 · {{ selChapter.sys.status }}
                  </span>
                  <span v-else class="badge badge-dim">写作台尚未建章</span>
                </div>
                <h2 class="ol-stage-title">第{{ selChapter.no }}章　{{ selChapter.title }}</h2>
              </div>
              <div class="ol-stage-actions">
                <button class="btn btn-neon" @click="goWrite(selChapter)">
                  {{ selChapter.sys ? '去写作台写这一章 →' : '＋ 建章并去写作台 →' }}
                </button>
              </div>
            </div>

            <!-- 总纲结构化细纲 -->
            <div v-if="selChapter.blocks && selChapter.blocks.length" class="ol-ch-blocks">
              <div v-for="(b, i) in selChapter.blocks" :key="i" class="ol-ch-block" :class="'k-' + b.k">
                <span class="ol-ch-k">{{ b.k }}</span>
                <span class="ol-ch-v">{{ b.v }}</span>
              </div>
            </div>

            <!-- 写作台实时状态（摘要 + 正文节选） -->
            <div v-if="selChapter.sys" class="ol-sys-box">
              <div class="ol-sys-head">
                <span>写作台当前数据</span>
                <button
                  v-if="selChapter.blocks && selChapter.blocks.length"
                  class="link-btn"
                  title="把上方总纲细纲覆盖写入写作台的「本章摘要」"
                  @click="syncSummaryToChapter(selChapter)"
                >
                  ↺ 将总纲细纲同步到写作台摘要
                </button>
              </div>
              <div class="ol-sys-row">
                <b>本章摘要：</b>
                <span>{{ selChapter.sys.summary || '（空）' }}</span>
              </div>
              <div v-if="selChapter.sys.content && selChapter.sys.content.trim()" class="ol-sys-row">
                <b>正文预览：</b>
                <span class="ol-sys-body">{{ truncate(selChapter.sys.content, 220) }}</span>
              </div>
            </div>

            <!-- 本章 AI 辅助区 -->
            <div class="ol-ai-box">
              <div class="ol-ai-head">
                <span class="ol-ai-title">✦ 本章 AI 大纲助手（串联全库资料）</span>
                <span v-if="chAi.meta" class="hint">{{ chAi.meta }}</span>
              </div>
              <div class="ol-ai-controls">
                <input
                  v-model="chAi.instruction"
                  class="inp ol-ai-inp"
                  :disabled="chAi.loading"
                  placeholder="可选修改要求：如「补强前十章小爽点」「让主角适应过程更自然，不要强行钩子」"
                />
                <button class="btn btn-sm btn-ai" :disabled="chAi.loading" @click="runRefineChapter">
                  {{ chAi.loading && chAi.mode === 'refine' ? '优化中…' : '✦ AI 优化本章细纲' }}
                </button>
                <button class="btn btn-sm btn-neon" :disabled="chAi.loading" @click="runChapterPlanFromOutline">
                  {{ chAi.loading && chAi.mode === 'plan' ? '规划中…' : '📋 AI 生成写作思路' }}
                </button>
              </div>

              <div v-if="chAi.loading" class="ai-loading">
                <div class="loader"></div>
                <span>正在结合全库总纲、人物、世界观、时间线与伏笔进行推理…</span>
              </div>
              <div v-if="chAi.error" class="ai-error">⚠ {{ chAi.error }}</div>

              <!-- AI 优化细纲结果 -->
              <div v-if="chAi.mode === 'refine' && (chAi.outlineText || chAi.summaryDraft)" class="ol-ai-result">
                <div v-if="chAi.analysis" class="ol-ai-note"><b>优化要点：</b>{{ chAi.analysis }}</div>
                <div v-if="chAi.outlineText" class="ol-ai-sec">
                  <div class="ol-ai-sec-head">
                    <span>优化后的规范分章细纲（可贴回总纲）</span>
                    <button class="link-btn" @click="copyStr(chAi.outlineText)">复制</button>
                  </div>
                  <pre class="ol-ai-pre">{{ chAi.outlineText }}</pre>
                </div>
                <div v-if="chAi.summaryDraft" class="ol-ai-sec">
                  <div class="ol-ai-sec-head">
                    <span>精炼版写作台摘要（可直接微调并一键同步）</span>
                    <button class="btn btn-sm btn-neon" @click="syncSummaryToChapter(selChapter, chAi.summaryDraft)">
                      ↺ 一键同步到写作台本章摘要
                    </button>
                  </div>
                  <textarea v-model="chAi.summaryDraft" class="dp-edit" rows="5" spellcheck="false"></textarea>
                </div>
              </div>

              <!-- AI 生成的 2500-3000 字写作思路 -->
              <div v-if="chAi.mode === 'plan' && chAi.planText" class="ol-ai-result">
                <div class="ol-ai-sec-head">
                  <span>本章 2500—3000 字写作思路（已缓存，进写作台点 AI 助手可直接按此写整章）</span>
                  <div style="display: flex; gap: 8px">
                    <button class="link-btn" @click="copyStr(chAi.planText)">复制</button>
                    <button class="btn btn-sm btn-neon" @click="goWrite(selChapter)">去写作台写整章 →</button>
                  </div>
                </div>
                <pre class="ol-ai-pre">{{ chAi.planText }}</pre>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ==================== TAB 2：六卷总览（横向时间轴 + 不跳动双栏详览） ==================== -->
      <div v-else-if="activeTab === 'volumes' && doc.volumes.length" class="ol-tab-body">
        <div class="ol-vol-strip">
          <button
            v-for="v in doc.volumes"
            :key="v.index"
            class="ol-vol-pill"
            :class="{ active: openVol === v.index }"
            @click="openVol = v.index"
          >
            <div class="ovp-top">
              <span class="ol-vol-no">{{ v.name }}</span>
              <span class="ol-vol-years">{{ v.from }}—{{ v.to }}</span>
            </div>
            <div class="ovp-title">{{ v.title }}</div>
            <div v-if="v.oneLine" class="ovp-line">{{ truncate(v.oneLine, 34) }}</div>
          </button>
        </div>

        <div v-if="activeVolume" class="ol-vol-stage panel">
          <div class="ol-vol-stage-head">
            <div>
              <div class="ol-stage-eyebrow">
                <span class="badge badge-violet">{{ activeVolume.name }}</span>
                <span class="badge badge-cyan">{{ activeVolume.from }}—{{ activeVolume.to }}</span>
                <span v-if="activeVolume.space" class="badge badge-dim">空间：{{ activeVolume.space }}</span>
              </div>
              <h2 class="ol-stage-title">{{ activeVolume.name }} · {{ activeVolume.title }}</h2>
              <p v-if="activeVolume.oneLine" class="ol-vol-oneline">“{{ activeVolume.oneLine }}”</p>
              <div v-if="activeVolumeCost" class="ol-vol-cost">
                <b>本卷代价设计：</b>{{ activeVolumeCost }}
              </div>
            </div>
          </div>

          <!-- 5 个子节双栏整齐排版 -->
          <div class="ol-vol-subgrid">
            <div v-for="s in activeVolume.sections" :key="s.num" class="ol-subsec-card">
              <div class="ol-subsec-title"><span class="ol-num">{{ s.num }}</span>{{ s.title }}</div>
              <template v-for="(b, bi) in groupLines(s.lines)" :key="bi">
                <p v-if="b.t === 'p'" class="ol-p">{{ b.v }}</p>
                <div v-else-if="b.t === 'li'" class="ol-li">{{ b.v.replace(/^· /, '') }}</div>
                <div v-else-if="b.t === 'tight'" class="ol-tight"><span v-for="(it, ii) in b.items" :key="ii">{{ it }}</span></div>
                <template v-else><p v-for="(it, ii) in b.items" :key="ii" class="ol-p">{{ it }}</p></template>
              </template>
            </div>
          </div>

          <!-- 分卷 AI 拆解区 -->
          <div class="ol-ai-box" style="margin-top: 16px">
            <div class="ol-ai-head">
              <span class="ol-ai-title">✦ AI 分卷施工拆解（{{ activeVolume.name }} · {{ activeVolume.title }}）</span>
              <span v-if="volAi.meta" class="hint">{{ volAi.meta }}</span>
            </div>
            <div class="ol-ai-controls">
              <input
                v-model="volAi.instruction"
                class="inp ol-ai-inp"
                :disabled="volAi.loading"
                placeholder="可选侧重方向：如「重点拆解本卷 3 场核心金融做局与海战」「细化历史人物出场节点」"
              />
              <button class="btn btn-sm btn-ai" :disabled="volAi.loading" @click="runVolumeBreakdown">
                {{ volAi.loading ? '拆解中…' : '✦ AI 拆解本卷细纲与伏笔' }}
              </button>
            </div>
            <div v-if="volAi.loading" class="ai-loading">
              <div class="loader"></div>
              <span>正在对照全库总纲、历史人物使用表与史实年表拆解{{ activeVolume.name }}…</span>
            </div>
            <div v-if="volAi.error" class="ai-error">⚠ {{ volAi.error }}</div>
            <div v-if="volAi.content" class="ol-ai-result">
              <div class="ol-ai-sec-head">
                <span>{{ activeVolume.name }}施工拆解结果</span>
                <div style="display: flex; gap: 8px">
                  <button class="btn btn-sm btn-neon" :disabled="volAi.saving" @click="saveVolumeBreakdownToLibrary">
                    {{ volAi.saving ? '保存中…' : '＋ 存为补充大纲资料' }}
                  </button>
                  <button class="btn btn-sm" @click="copyStr(volAi.content)">复制</button>
                </div>
              </div>
              <pre class="ol-ai-pre">{{ volAi.content }}</pre>
            </div>
          </div>
        </div>
      </div>

      <!-- ==================== TAB 3：总纲全文（9 编左右目录阅读） ==================== -->
      <div v-else-if="activeTab === 'fulltext' && doc.parts.length" class="ol-tab-body">
        <div class="ol-text-split">
          <aside class="ol-part-rail panel">
            <div class="rail-head" style="margin-bottom: 8px">
              <span>总纲目录 · {{ doc.parts.length }} 编</span>
            </div>
            <button
              v-if="doc.cover.guide && doc.cover.guide.length"
              class="ol-part-nav"
              :class="{ active: showGuide }"
              @click="showGuide = true"
            >
              <span class="ol-part-no">凡例</span>
              <span class="opn-title">创作施工图凡例</span>
              <span class="opn-cnt">{{ doc.cover.guide.length }} 条</span>
            </button>
            <button
              v-for="p in doc.parts"
              :key="p.no"
              class="ol-part-nav"
              :class="{ active: !showGuide && activePartNo === p.no }"
              @click="
                showGuide = false;
                activePartNo = p.no;
              "
            >
              <span class="ol-part-no">第{{ p.noCn }}编</span>
              <span class="opn-title">{{ p.title }}</span>
              <span class="opn-cnt">{{ p.sections.length }} 节</span>
            </button>
          </aside>

          <div class="ol-part-stage panel">
            <template v-if="showGuide && doc.cover.guide.length">
              <div class="ol-stage-head">
                <h2 class="ol-stage-title">凡例（总纲编纂原则）</h2>
              </div>
              <div v-for="(g, i) in doc.cover.guide" :key="i" class="ol-li" style="margin-bottom: 10px">{{ g }}</div>
            </template>

            <template v-else-if="activePart">
              <div class="ol-part-stage-head">
                <div>
                  <span class="ol-part-no">第{{ activePart.noCn }}编</span>
                  <h2 class="ol-stage-title" style="display: inline-block; margin-left: 10px">{{ activePart.title }}</h2>
                </div>
                <div class="search-box" style="max-width: 240px; height: 34px">
                  <span class="s-ico">⌕</span>
                  <input v-model="partQuery" placeholder="本编内搜索…" />
                </div>
              </div>

              <div class="ol-part-chips" style="padding: 8px 0 12px">
                <span v-for="s in activePart.sections" :key="s.num" class="chip chip-hot">{{ s.num }} {{ s.title }}</span>
              </div>

              <template v-if="activePart.preamble && activePart.preamble.length">
                <p v-for="(l, i) in activePart.preamble" :key="'pre' + i" class="ol-p">{{ l }}</p>
              </template>

              <div v-for="s in filteredPartSections" :key="s.num" class="ol-sec">
                <div class="ol-sec-title">
                  <span class="ol-num">{{ s.num }}</span>{{ s.title }}
                  <template v-if="s.kind === 'volume'">
                    <button class="btn btn-sm btn-neon" style="margin-left: 8px" @click="activeTab = 'volumes'">去「六卷总览」查看 →</button>
                  </template>
                  <template v-else-if="s.kind === 'chapterList' || s.kind === 'chapterGroups'">
                    <button class="btn btn-sm btn-neon" style="margin-left: 8px" @click="activeTab = 'chapters'">去「首卷分章细纲」查看 →</button>
                  </template>
                </div>
                <template v-if="s.kind === 'text' || s.kind === 'volumeIntro'">
                  <template v-for="(b, bi) in groupLines(s.lines)" :key="bi">
                    <p v-if="b.t === 'p'" class="ol-p">{{ b.v }}</p>
                    <div v-else-if="b.t === 'li'" class="ol-li">{{ b.v.replace(/^· /, '') }}</div>
                    <div v-else-if="b.t === 'tight'" class="ol-tight"><span v-for="(it, ii) in b.items" :key="ii">{{ it }}</span></div>
                    <template v-else><p v-for="(it, ii) in b.items" :key="ii" class="ol-p">{{ it }}</p></template>
                  </template>
                </template>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- ==================== TAB 4：补充大纲资料 ==================== -->
      <div v-else-if="activeTab === 'others'" class="ol-tab-body">
        <div class="toolbar panel" style="margin-bottom: 12px">
          <span class="hint">展示资料库中分类为「大纲」的其他补充文档（如代价设计、分卷 AI 施工拆解等）</span>
          <div class="spacer"></div>
          <button class="btn btn-sm btn-neon" @click="store.openModal('library', { category: '大纲' })">＋ 新建大纲资料</button>
        </div>
        <div v-if="!otherItems.length" class="empty">
          <div class="em-ico">▦</div>
          <h3>暂无其他大纲资料</h3>
          <p>可以在「六卷总览」使用 AI 拆解分卷并保存，或点击右上角新建补充大纲。</p>
        </div>
        <div v-else class="ol-other-grid">
          <div v-for="it in otherItems" :key="it.id" class="ol-other-card panel">
            <div class="ol-other-head">
              <h3 class="card-title">{{ it.title }}</h3>
              <div class="ol-other-actions">
                <button class="btn btn-sm" @click="openOther[it.id] = !openOther[it.id]">{{ openOther[it.id] ? '收起' : '展开全文' }}</button>
                <button class="btn btn-sm btn-ai" @click="openEdit(it)">✎ 编辑</button>
              </div>
            </div>
            <div v-if="it.source || it.note" class="hint">{{ it.source }}<template v-if="it.source && it.note"> · </template>{{ it.note }}</div>
            <p v-if="!openOther[it.id]" class="card-desc clamp">{{ it.excerpt }}</p>
            <div v-else class="ol-other-full">
              <template v-for="(b, bi) in groupLines((it.excerpt || '').split('\n'))" :key="bi">
                <p v-if="b.t === 'p'" class="ol-p">{{ b.v }}</p>
                <div v-else-if="b.t === 'li'" class="ol-li">{{ b.v.replace(/^· /, '') }}</div>
                <div v-else-if="b.t === 'tight'" class="ol-tight"><span v-for="(x, ii) in b.items" :key="ii">{{ x }}</span></div>
                <template v-else><p v-for="(x, ii) in b.items" :key="ii" class="ol-p">{{ x }}</p></template>
              </template>
            </div>
          </div>
        </div>
      </div>

      <!-- ==================== 弹窗：AI 总纲诊断 ==================== -->
      <div v-if="diag.open" class="modal-mask" @click.self="!diag.loading && (diag.open = false)">
        <div class="modal ai-modal" role="dialog" aria-modal="true">
          <div class="modal-head">
            <h2>✦ AI 总纲深度诊断（对标起点 + 番茄双平台）</h2>
            <button class="icon-btn" @click="!diag.loading && (diag.open = false)">✕</button>
          </div>
          <div class="modal-body ai-panel-body">
            <div class="hint">
              串联全库资料（总纲、首卷 30 章、人物库、世界观、史实与故事时间线、伏笔台、记忆库），诊断开篇留存、节奏张力、史实时间线隐患与最值得先改的 3 处要点。
            </div>
            <textarea
              v-model="diag.instruction"
              class="inp"
              rows="2"
              :disabled="diag.loading"
              placeholder="可选关注点（可留空）：如「重点评估前 10 章在番茄的留存风险」「核查卷一到卷二的历史人物时间线」"
            ></textarea>
            <div class="ai-result-actions">
              <button class="btn btn-neon" :disabled="diag.loading" @click="runDiagnose">
                {{ diag.loading ? '诊断分析中…' : diag.content ? '重新诊断' : '✦ 开始全库总纲诊断' }}
              </button>
              <button v-if="diag.content" class="btn" @click="copyStr(diag.content)">复制报告</button>
              <span v-if="diag.meta" class="hint">{{ diag.meta }}</span>
            </div>
            <div v-if="diag.loading" class="ai-loading">
              <div class="loader"></div>
              <span>正在通读全库总纲、30 章细纲与史实资料进行诊断…</span>
            </div>
            <div v-if="diag.error" class="ai-error">⚠ {{ diag.error }}</div>
            <pre v-if="diag.content" class="ol-ai-pre" style="max-height: 440px">{{ diag.content }}</pre>
          </div>
        </div>
      </div>

      <!-- ==================== 弹窗：AI 续推后续章节细纲 ==================== -->
      <div v-if="nextAi.open" class="modal-mask" @click.self="!nextAi.loading && (nextAi.open = false)">
        <div class="modal ai-modal" role="dialog" aria-modal="true">
          <div class="modal-head">
            <h2>✦ AI 续推后续章节细纲（自动衔接总纲与已有末尾章）</h2>
            <button class="icon-btn" @click="!nextAi.loading && (nextAi.open = false)">✕</button>
          </div>
          <div class="modal-body ai-panel-body">
            <div class="ai-task-row" style="align-items: center">
              <span class="hint">续推章数：</span>
              <button v-for="n in [2, 3, 5]" :key="n" class="wc-pill" :class="{ active: nextAi.count === n }" :disabled="nextAi.loading" @click="nextAi.count = n">
                {{ n }} 章
              </button>
              <span class="hint" style="margin-left: auto">每章按 2500—3000 字正文骨架设计，生成后可一键建章进写作台</span>
            </div>
            <textarea
              v-model="nextAi.instruction"
              class="inp"
              rows="2"
              :disabled="nextAi.loading"
              placeholder="可选方向要求（可留空）：如「重点写返航被押澎湖后的初入苦力营，引入赵虎与查账冲突」"
            ></textarea>
            <div class="ai-result-actions">
              <button class="btn btn-neon" :disabled="nextAi.loading" @click="runNextChapters">
                {{ nextAi.loading ? '推演中…' : nextAi.chapters.length ? '重新推演' : `✦ 开始续推 ${nextAi.count} 章细纲` }}
              </button>
              <span v-if="nextAi.meta" class="hint">{{ nextAi.meta }}</span>
            </div>
            <div v-if="nextAi.loading" class="ai-loading">
              <div class="loader"></div>
              <span>正在依据总纲分卷进度与末尾章节衔接推演后续细纲…</span>
            </div>
            <div v-if="nextAi.error" class="ai-error">⚠ {{ nextAi.error }}</div>
            <div v-if="nextAi.overview" class="ol-ai-note"><b>整体节奏衔接：</b>{{ nextAi.overview }}</div>
            <div v-if="nextAi.chapters.length" class="ol-next-list">
              <div v-for="(item, idx) in nextAi.chapters" :key="idx" class="ol-next-card">
                <div class="ol-next-head">
                  <b>{{ item.title }}</b>
                  <button class="btn btn-sm" :class="item.created ? '' : 'btn-neon'" :disabled="item.created" @click="createNextChapter(item)">
                    {{ item.created ? '✓ 已建章' : '＋ 同步建章到写作台' }}
                  </button>
                </div>
                <p class="ol-p">{{ item.summary }}</p>
                <div v-if="item.notes" class="hint">设定/伏笔提示：{{ item.notes }}</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ==================== 弹窗：编辑大纲原文（全屏 + AI 辅助） ==================== -->
      <div v-if="editOpen" class="modal-mask" @click.self="closeEdit">
        <div class="modal ol-editor-modal" role="dialog" aria-modal="true">
          <div class="modal-head">
            <h2>✎ 编辑大纲原文 · {{ editItem ? editItem.title : '' }}</h2>
            <div style="display: flex; gap: 8px; align-items: center">
              <button class="btn btn-sm btn-ai" @click="editAi.open = !editAi.open">
                {{ editAi.open ? '收起 AI 辅助' : '✦ AI 辅助拟写段落' }}
              </button>
              <button class="icon-btn" title="关闭 (Esc)" @click="closeEdit">✕</button>
            </div>
          </div>
          <div class="modal-body ol-editor-body">
            <div v-if="editAi.open" class="ol-ai-box" style="margin-bottom: 4px">
              <div class="ol-ai-controls">
                <input
                  v-model="editAi.instruction"
                  class="inp ol-ai-inp"
                  :disabled="editAi.loading"
                  placeholder="告诉 AI 要补充或改写的大纲内容（如：按总纲格式写第31—32章细纲 / 补一条东南海商物价规则）"
                />
                <button class="btn btn-sm btn-neon" :disabled="editAi.loading || !editAi.instruction.trim()" @click="runEditAssist">
                  {{ editAi.loading ? '生成中…' : '✦ 生成规范段落' }}
                </button>
              </div>
              <div v-if="editAi.error" class="ai-error">⚠ {{ editAi.error }}</div>
              <div v-if="editAi.draft" class="ol-ai-result">
                <div class="ol-ai-sec-head">
                  <span>AI 生成的大纲段落（符合解析格式）</span>
                  <div style="display: flex; gap: 8px">
                    <button class="btn btn-sm btn-neon" @click="appendEditDraft">＋ 追加到原文末尾</button>
                    <button class="btn btn-sm" @click="copyStr(editAi.draft)">复制</button>
                  </div>
                </div>
                <pre class="ol-ai-pre" style="max-height: 180px">{{ editAi.draft }}</pre>
              </div>
            </div>

            <div class="hint">
              保存后系统会按「第X编 / X.Y 节 / 卷标题（年份）/ 第N章 标题」自动重新解析。请保持标题行格式（如 <code>5.1　卷一　鲸波起处（1622—1625）</code>、<code>第1章　遗物</code>）。
            </div>
            <textarea v-model="editText" class="ol-editor" spellcheck="false"></textarea>
          </div>
          <div class="modal-foot">
            <span class="hint" style="margin-right: auto">{{ fmtNum(countWords(editText)) }} 字</span>
            <button class="btn" :disabled="saving" @click="closeEdit">取消</button>
            <button class="btn btn-neon" :disabled="saving" @click="saveEdit">{{ saving ? '保存中…' : '保存并重新解析' }}</button>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>
