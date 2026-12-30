<script setup>
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { parseOutline } from '../outlineParserV6.js';
import { fmtNum, countWords } from '../utils.js';

const store = useAppStore();
const router = useRouter();

/* ---------------- 大纲资料选择：优先 v7 爆款争霸版，其次最长 # 第X编 ---------------- */
const isOutlineRelated = (x) => x.category === '大纲' || /^总纲\s*\d/.test(String(x.source || ''));
const outlineLibs = computed(() => store.library.filter(isOutlineRelated));
const mainItem = computed(() => {
  const pool = outlineLibs.value.filter((x) => /^#\s+第[一二三四五六七八九十]+编/m.test(x.excerpt || ''));
  const list = pool.length ? pool : outlineLibs.value;
  return (
    list.slice().sort((a, b) => {
      const aV7 = /v7\.0|爆款争霸/i.test(`${a.title || ''}\n${(a.excerpt || '').slice(0, 300)}`) ? 1 : 0;
      const bV7 = /v7\.0|爆款争霸/i.test(`${b.title || ''}\n${(b.excerpt || '').slice(0, 300)}`) ? 1 : 0;
      if (aV7 !== bV7) return bV7 - aV7;
      return (b.excerpt || '').length - (a.excerpt || '').length;
    })[0] || null
  );
});
const otherItems = computed(() => outlineLibs.value.filter((x) => !mainItem.value || x.id !== mainItem.value.id));
const doc = computed(() => (mainItem.value ? parseOutline(mainItem.value.excerpt || '') : null));

const heading = computed(() => {
  const t = (mainItem.value && mainItem.value.title) || '总纲';
  const m = t.match(/^(《.+?》)(.*)$/);
  return m ? { book: m[1], sub: m[2].trim() || '总纲' } : { book: '', sub: t };
});

/* ---------------- 顶部吸顶导航 & 全局实时检索 ---------------- */
const TABS_ALL = [
  { id: 'ov-cockpit', label: '总览沙盘' },
  { id: 'ov-vols', label: '六卷争霸' },
  { id: 'ov-chs', label: '首卷 30 章' },
  { id: 'ov-drama', label: '名场面 & 伏笔' },
  { id: 'ov-history', label: '史实与科技' },
  { id: 'ov-parts', label: '总纲全文' },
  { id: 'ov-other', label: '其他资料' },
];
const tabs = computed(() => {
  if (!doc.value) return [];
  return TABS_ALL.filter((t) => {
    if (t.id === 'ov-other') return otherItems.value.length > 0;
    if (t.id === 'ov-drama') return doc.value.highlights.length > 0 || doc.value.foreshadows.length > 0;
    if (t.id === 'ov-history') {
      return !!(doc.value.histTimeline || doc.value.histPeople || doc.value.hardTables.length || doc.value.bannedWords || doc.value.dataTables.length);
    }
    return true;
  });
});
const activeTab = ref('ov-cockpit');
function scrollTo(id) {
  activeTab.value = id;
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const searchQ = ref('');
const qNorm = computed(() => searchQ.value.trim().toLowerCase());
const matchText = (...vals) => {
  if (!qNorm.value) return true;
  return vals.some((v) => String(v || '').toLowerCase().includes(qNorm.value));
};

/* ---------------- 男女主锁死卡（从实时人物库读取，兼容任意作品） ---------------- */
const leadChars = computed(() => {
  const list = store.characters || [];
  const female = list.find((c) => /女主/.test(c.role || '') || /女主/.test(c.tags || ''));
  const male = list.find((c) => c !== female && (/男主|主角/.test(c.role || '') || /男主|主角/.test(c.tags || '')));
  const out = [];
  if (male) out.push({ ...male, _leadRole: 'male' });
  if (female) out.push({ ...female, _leadRole: 'female' });
  return out;
});
const splitTags = (s) =>
  String(s || '')
    .split(/[,，、\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/* ---------------- 写作进度联动 ---------------- */
const sysNo = computed(() => {
  const map = new Map();
  for (const c of store.chapters) {
    const m = String(c.title || '').match(/^第\s*(\d+)\s*章/);
    if (m) map.set(Number(m[1]), c);
  }
  return map;
});
const progressStats = computed(() => {
  const chs = store.chapters || [];
  const drafted = chs.filter((c) => countWords(c.content) > 0).length;
  const finished = chs.filter((c) => c.status === '定稿').length;
  const ch30Written = doc.value
    ? doc.value.chapters30.filter((c) => sysNo.value.get(c.no) && countWords(sysNo.value.get(c.no).content) > 0).length
    : 0;
  const total30 = doc.value ? doc.value.chapters30.length : 30;
  return {
    created: chs.length,
    drafted,
    finished,
    totalWords: chs.reduce((s, c) => s + countWords(c.content), 0),
    ch30Written,
    total30,
    ch30Pct: total30 ? Math.round((ch30Written / total30) * 100) : 0,
  };
});

/* ---------------- 争霸进阶条 ---------------- */
const upgradeRows = computed(() => (doc.value && doc.value.upgradeTable ? doc.value.upgradeTable.rows : []));
function volRoadmapMeta(v, idx) {
  const row = upgradeRows.value[idx];
  return {
    power: row ? stripMd(row[3]) : v.power || v.space,
    weapon: row ? stripMd(row[5]) : '',
    thrill: row ? stripMd(row[6]) : v.oneLine,
  };
}
function jumpToVol(index) {
  openVol.value = index;
  const v = doc.value && doc.value.volumes.find((x) => x.index === index);
  if (v && v.stages.length) {
    openStage.value = { ...openStage.value, [stageKey(index, v.stages[0].no)]: true };
  }
  scrollTo('ov-vols');
}

/* ---------------- 六卷：卷 / 阶段 / 单元 展开与筛选 ---------------- */
const openVol = ref(1);
const openStage = ref({});
const unitOpen = ref({});
const unitFilter = ref('all'); // all | cool | cost | anchor
const stageKey = (vIdx, sNo) => `${vIdx}-${sNo}`;
const isStageOpen = (vIdx, sNo) => !!openStage.value[stageKey(vIdx, sNo)] || !!qNorm.value;
function toggleStage(vIdx, sNo) {
  const k = stageKey(vIdx, sNo);
  openStage.value = { ...openStage.value, [k]: !openStage.value[k] };
}
function toggleVol(i) {
  openVol.value = openVol.value === i ? null : i;
}
function expandAllStages(v) {
  const next = { ...openStage.value };
  for (const s of v.stages) next[stageKey(v.index, s.no)] = true;
  openStage.value = next;
}
function collapseAllStages(v) {
  const next = { ...openStage.value };
  for (const s of v.stages) delete next[stageKey(v.index, s.no)];
  openStage.value = next;
}
const unitKey = (vIdx, code) => `${vIdx}-${code}`;
const isUnitOpen = (vIdx, code) => !!unitOpen.value[unitKey(vIdx, code)] || !!qNorm.value;
function toggleUnit(vIdx, code) {
  const k = unitKey(vIdx, code);
  unitOpen.value = { ...unitOpen.value, [k]: !unitOpen.value[k] };
}
const unitCountOf = (v) => v.stages.reduce((n, s) => n + s.units.length, 0);
const unitMatches = (u) => {
  if (unitFilter.value === 'cool' && !u.fields.some((f) => f.k === '爽点')) return false;
  if (unitFilter.value === 'cost' && !u.fields.some((f) => f.k === '代价')) return false;
  if (unitFilter.value === 'anchor' && !u.fields.some((f) => f.k === '史锚')) return false;
  if (!qNorm.value) return true;
  return matchText(u.code, u.name, ...u.fields.map((f) => f.v));
};
const stageUnits = (s) => s.units.filter(unitMatches);
const filteredVols = computed(() => {
  if (!doc.value) return [];
  if (!qNorm.value && unitFilter.value === 'all') return doc.value.volumes;
  return doc.value.volumes.filter(
    (v) =>
      (unitFilter.value === 'all' && matchText(v.name, v.title, v.oneLine, v.space, v.power)) ||
      v.stages.some((s) => (unitFilter.value === 'all' && matchText(s.name, s.task)) || stageUnits(s).length > 0)
  );
});

/* ---------------- 首卷 30 章 ---------------- */
const selCh = ref(1);
const groupFilter = ref('all');
const selChapter = computed(() => (doc.value ? doc.value.chapters30.find((c) => c.no === selCh.value) || null : null));
const groups30View = computed(() => {
  if (!doc.value) return [];
  return doc.value.groups30.length ? doc.value.groups30 : [{ name: '首卷 30 章', from: 1, to: 999, func: '', mood: '' }];
});
const visibleGroups30 = computed(() => {
  return groups30View.value.filter((g) => {
    if (groupFilter.value !== 'all' && g.name !== groupFilter.value) return false;
    return chsInGroup(g).length > 0;
  });
});
const chsInGroup = (g) => {
  if (!doc.value) return [];
  return doc.value.chapters30.filter(
    (c) => c.no >= g.from && c.no <= g.to && matchText(`第${c.no}章`, c.title, ...c.fields.map((f) => f.v))
  );
};
const chHas = (c, key) => c.fields.some((f) => f.k === key);
function toggleCh(no) {
  selCh.value = selCh.value === no ? null : no;
}
function stepCh(delta) {
  if (!doc.value || !doc.value.chapters30.length) return;
  const list = doc.value.chapters30;
  const idx = list.findIndex((c) => c.no === selCh.value);
  const next = list[(idx + delta + list.length) % list.length];
  if (next) selCh.value = next.no;
}
function goWrite(no) {
  const sc = sysNo.value.get(no);
  if (!sc) {
    router.push('/writing');
    return;
  }
  store.activeChapterId = sc.id;
  store.ctx.chapterId = sc.id;
  router.push('/writing');
}

/* ---------------- 名场面 & 跨卷伏笔 ---------------- */
const filteredHighlights = computed(() => {
  if (!doc.value) return [];
  return doc.value.highlights.filter((h) => matchText(h.code, h.pos, h.title, h.visual, h.quote));
});
const filteredForeshadows = computed(() => {
  if (!doc.value) return [];
  return doc.value.foreshadows.filter((f) => matchText(f.code, f.title, f.plant, f.echo, f.payoff));
});
function sysForeshadowStatus(f) {
  const hit = (store.foreshadow || []).find((x) => {
    const a = String(x.title || '');
    const b = String(f.title || '');
    return a && b && (a.includes(f.code) || b.includes(a.slice(0, 3)) || a.includes(b.slice(0, 4)));
  });
  return hit ? hit.status : '';
}

/* ---------------- 历史红线切换 ---------------- */
const histTab = ref('timeline'); // timeline | people | hard | banned | data
const histTabs = computed(() => {
  if (!doc.value) return [];
  const list = [];
  if (doc.value.histTimeline) list.push({ id: 'timeline', label: '史实年表' });
  if (doc.value.histPeople) list.push({ id: 'people', label: `历史人物 (${doc.value.histPeople.rows.length})` });
  if (doc.value.hardTables.length) list.push({ id: 'hard', label: doc.value.ruleMode === 'tech' ? '科技攀爬表' : '技术硬边界' });
  if (doc.value.bannedWords) list.push({ id: 'banned', label: '禁用词替换' });
  if (doc.value.dataTables.length) list.push({ id: 'data', label: '数据核对表' });
  return list;
});
const filterTableRows = (rows) => {
  if (!qNorm.value) return rows || [];
  return (rows || []).filter((r) => r.some((cell) => String(cell || '').toLowerCase().includes(qNorm.value)));
};

/* ---------------- 总纲全文 · 按编 ---------------- */
const openParts = ref({ 1: true });
function togglePart(no) {
  openParts.value = { ...openParts.value, [no]: !openParts.value[no] };
}
function setAllParts(open) {
  if (!doc.value) return;
  const next = {};
  if (open) for (const p of doc.value.parts) next[p.no] = true;
  openParts.value = next;
}
function partMeta(p) {
  if (!doc.value) return '';
  if (p.kind === 'volumes') return `${doc.value.stats.volumes} 卷 · ${doc.value.stats.stages} 阶段 · ${doc.value.stats.units} 单元`;
  if (p.kind === 'chapters') return `${doc.value.stats.chapters30} 章细纲`;
  const tables = p.sections.reduce((n, s) => n + (s.blocks || []).filter((b) => b.t === 'table').length, 0);
  return `${p.sections.length} 节${tables ? ' · ' + tables + ' 表' : ''}`;
}
function partChips(p) {
  if (!doc.value) return [];
  if (p.kind === 'volumes') return doc.value.volumes.map((v) => `${v.name} ${v.title}（${v.chapters}章）`);
  if (p.kind === 'chapters') return ['三十章分布', ...doc.value.chapters30.map((c) => `第${c.no}章 ${c.title}`)];
  return p.sections.map((s) => s.title);
}

/* ---------------- 搜索命中总计 ---------------- */
const searchCount = computed(() => {
  if (!doc.value || !qNorm.value) return 0;
  let n = 0;
  for (const v of doc.value.volumes) for (const s of v.stages) n += stageUnits(s).length;
  n += doc.value.chapters30.filter((c) => matchText(`第${c.no}章`, c.title, ...c.fields.map((f) => f.v))).length;
  n += filteredHighlights.value.length;
  n += filteredForeshadows.value.length;
  return n;
});

/* ---------------- 内联渲染（转义后再处理 **粗体** / `code` / *斜体*） ---------------- */
function stripMd(s) {
  return String(s == null ? '' : s).replace(/\*\*/g, '').replace(/`/g, '').trim();
}
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function rich(text) {
  return escHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*([^*\n]+?)\*/g, '<em>$1</em>');
}
const brokenFigs = ref({});
const figUrl = (file) => `/outline-assets/${encodeURIComponent(file || '')}`;
const FIELD_CLASS = {
  情节: 'f-plot',
  兑付: 'f-pay',
  钩子: 'f-hook',
  伏笔: 'f-seed',
  代价: 'f-cost',
  功能: 'f-func',
  人情锚点: 'f-warm',
  痛点: 'f-pain',
  爽点: 'f-cool',
  史锚: 'f-hist',
  名场面: 'f-cool',
};
function fieldClass(k) {
  return FIELD_CLASS[k] || 'f-other';
}

/* 默认展开：卷一 + 该卷第一阶段；选第 1 章；对齐历史红线首 tab */
watch(
  doc,
  (d) => {
    if (!d) return;
    if (d.volumes.length) {
      if (openVol.value == null || !d.volumes.some((v) => v.index === openVol.value)) openVol.value = d.volumes[0].index;
      const v0 = d.volumes.find((v) => v.index === openVol.value) || d.volumes[0];
      openStage.value = v0 && v0.stages.length ? { [stageKey(v0.index, v0.stages[0].no)]: true } : {};
    }
    if (!d.chapters30.some((c) => c.no === selCh.value)) selCh.value = d.chapters30.length ? d.chapters30[0].no : null;
    if (histTabs.value.length && !histTabs.value.some((t) => t.id === histTab.value)) histTab.value = histTabs.value[0].id;
  },
  { immediate: true }
);

/* ---------------- 一键导入新版总纲（.md / .txt / .docx） ---------------- */
const fileInput = ref(null);
const importing = ref(false);
function triggerImport() {
  if (importing.value) return;
  if (fileInput.value) fileInput.value.click();
}
async function onImportFile(e) {
  const file = e.target && e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file || !store.currentId) return;
  importing.value = true;
  try {
    const fd = new FormData();
    fd.append('category', '大纲');
    fd.append('files', file);
    const res = await api.upload(`/projects/${store.currentId}/library/upload`, fd);
    await store.reload('library');
    if (res && res.errors && res.errors.length) {
      store.toast('部分导入失败：' + res.errors.join('；'), 'err');
    } else {
      store.toast(`已导入「${file.name}」，总纲作战台已刷新`);
    }
  } catch (err) {
    store.toast('导入失败：' + (err.message || '未知错误'), 'err');
  } finally {
    importing.value = false;
  }
}

/* ---------------- 编辑原文（全屏） ---------------- */
const editOpen = ref(false);
const editItem = ref(null);
const editText = ref('');
const saving = ref(false);
function openEdit(item) {
  if (!item) return;
  editItem.value = item;
  editText.value = item.excerpt || '';
  editOpen.value = true;
}
function closeEdit() {
  if (saving.value) return;
  editOpen.value = false;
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
    editItem.value.excerpt = v;
    editOpen.value = false;
    store.toast('大纲已保存并重新解析');
    saving.value = false;
    store.reload('library').catch((e) => store.toast('大纲已保存，但刷新列表失败：' + (e.message || '未知错误'), 'err'));
  } catch (e) {
    store.toast('保存失败：' + (e.message || '未知错误'), 'err');
    saving.value = false;
  }
}
function onKeydown(e) {
  if (e.key === 'Escape' && editOpen.value) closeEdit();
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

/* 其他大纲资料展开 */
const openOther = ref({});
</script>

<template>
  <section class="view outline-view">
    <input ref="fileInput" type="file" accept=".md,.markdown,.txt,.docx" style="display:none" @change="onImportFile" />

    <!-- 空状态 -->
    <div v-if="!mainItem" class="empty">
      <div class="em-ico">▦</div>
      <h3>还没有大纲资料</h3>
      <p>直接上传总纲（.md / .docx / .txt），这里会自动解析成番茄/红果爆款争霸大纲作战台。</p>
      <div class="ov-empty-acts">
        <button class="btn btn-neon" :disabled="importing" @click="triggerImport">{{ importing ? '导入中…' : '⇧ 导入总纲 (.md)' }}</button>
        <router-link class="btn" to="/library">去资料库</router-link>
      </div>
    </div>

    <template v-else>
      <!-- ============ Hero 战略总览 ============ -->
      <div class="panel ov-hero">
        <div class="ov-hero-main">
          <div class="eyebrow">
            OUTLINE WAR ROOM · {{ doc.meta.version || 'v6.0' }} · {{ doc.stats.volumes }} 卷 {{ doc.stats.totalChapters }} 章 · {{ doc.stats.stages }} 阶段 · {{ doc.stats.units }} 单元
          </div>
          <h1 class="ov-title">
            {{ heading.book }}<span class="ov-title-sub">{{ heading.sub }}</span>
          </h1>
          <p v-if="doc.meta.tagline" class="ov-hero-tagline">“{{ doc.meta.tagline }}”</p>
          <div class="ov-hero-tags">
            <span v-if="doc.meta.version === 'v7.0'" class="badge badge-gold">爆款争霸版</span>
            <span class="badge badge-cyan">{{ doc.stats.parts }} 编 · {{ doc.stats.volumes }} 卷</span>
            <span class="badge badge-violet">{{ doc.stats.totalChapters }} 章 · {{ doc.stats.units }} 单元</span>
            <span v-if="doc.stats.coolUnits" class="badge badge-green">爽点 {{ doc.stats.coolUnits }}/{{ doc.stats.units }}</span>
            <span v-if="doc.stats.highlights" class="badge badge-pink">S 级名场面 {{ doc.stats.highlights }}</span>
            <span v-if="doc.stats.foreshadows" class="badge badge-violet">伏笔 {{ doc.stats.foreshadows }}</span>
            <span v-if="doc.stats.histPeople" class="badge badge-dim">史实人物 {{ doc.stats.histPeople }} · {{ doc.stats.tables }} 表</span>
          </div>
        </div>
        <div class="ov-hero-side">
          <div class="ov-kpis">
            <div class="ov-kpi"><b>{{ doc.stats.volumes }}</b><small>卷</small></div>
            <div class="ov-kpi"><b>{{ doc.stats.units }}</b><small>单元</small></div>
            <div class="ov-kpi ov-kpi-gold"><b>{{ doc.stats.coolUnits || doc.stats.chapters30 }}</b><small>{{ doc.stats.coolUnits ? '爽点单元' : '章细纲' }}</small></div>
            <div class="ov-kpi ov-kpi-pink"><b>{{ doc.stats.highlights || doc.stats.foreshadows }}</b><small>{{ doc.stats.highlights ? '名场面' : '伏笔' }}</small></div>
            <div class="ov-kpi"><b>{{ doc.stats.histPeople || doc.stats.tables }}</b><small>{{ doc.stats.histPeople ? '史实人物' : '表格' }}</small></div>
            <div class="ov-kpi"><b>{{ fmtNum(doc.stats.chars) }}</b><small>字</small></div>
          </div>
          <div class="ov-hero-actions">
            <span class="hint">来源：{{ mainItem.source || mainItem.title }}</span>
            <button class="btn btn-sm" :disabled="importing" @click="triggerImport">{{ importing ? '导入中…' : '⇧ 导入总纲' }}</button>
            <button class="btn btn-ai" @click="openEdit(mainItem)">✎ 编辑大纲原文</button>
          </div>
        </div>
      </div>

      <!-- 吸顶多功能导航 + 实时搜索 -->
      <div class="ov-tabs">
        <button v-for="t in tabs" :key="t.id" class="ov-tab" :class="{ active: activeTab === t.id }" @click="scrollTo(t.id)">{{ t.label }}</button>
        <div class="ov-search-wrap">
          <span class="ov-search-ico">⌕</span>
          <input v-model="searchQ" class="ov-search" placeholder="检索单元 / 30章 / 名场面 / 伏笔 / 史实…" />
          <span v-if="qNorm" class="ov-search-count">{{ searchCount }}</span>
          <button v-if="qNorm" class="ov-search-clear" title="清空" @click="searchQ = ''">✕</button>
        </div>
      </div>

      <!-- ============ ① 总览沙盘 ============ -->
      <div id="ov-cockpit" class="ov-sec-head">
        <h2 class="sec-title">总览沙盘</h2>
        <span class="badge badge-gold">男女主锁死 · 争霸阶梯 · 创作进度</span>
        <span v-if="doc.meta.subtitle" class="hint">副标参考：{{ doc.meta.subtitle }}</span>
      </div>

      <!-- 爆款四引擎（v7.0 显示） -->
      <div v-if="doc.engines.length" class="ov-engines">
        <div v-for="(eng, ei) in doc.engines" :key="ei" class="ov-engine-card">
          <span class="ov-engine-no">0{{ ei + 1 }}</span>
          <p class="ov-engine-text" v-html="rich(eng)"></p>
        </div>
      </div>

      <!-- 男女主锁死卡 + 写作进度 -->
      <div class="ov-cockpit-grid">
        <div v-for="ch in leadChars" :key="ch.id" class="panel ov-lead-card" :class="ch._leadRole === 'male' ? 'lead-male' : 'lead-female'">
          <div class="ov-lead-head">
            <span class="ov-lead-badge">{{ ch._leadRole === 'male' ? '男主 · 锁死' : '女主 · 锁死' }}</span>
            <h3 class="ov-lead-name">{{ ch.name }}</h3>
            <span v-if="ch.age" class="ov-lead-age">{{ ch.age }} 岁</span>
            <router-link class="ov-lead-link" to="/characters">人物库 →</router-link>
          </div>
          <div class="ov-lead-role">{{ ch.role }}<template v-if="ch.camp"> · {{ ch.camp }}</template></div>
          <div v-if="splitTags(ch.tags).length" class="ov-lead-tags">
            <span v-for="tg in splitTags(ch.tags)" :key="tg" class="ov-chip">{{ tg }}</span>
          </div>
          <p class="ov-lead-desc">{{ ch.personality }}</p>
          <p v-if="ch.notes" class="ov-lead-note">{{ ch.notes }}</p>
        </div>

        <div class="panel ov-progress-card">
          <div class="ov-lead-head">
            <span class="ov-lead-badge badge-prog">写作联动</span>
            <h3 class="ov-lead-name">全书进度</h3>
            <router-link class="ov-lead-link" to="/writing">写作台 →</router-link>
          </div>
          <div class="ov-prog-nums">
            <div><b>{{ progressStats.created }}</b><small>已建章节</small></div>
            <div><b>{{ progressStats.drafted }}</b><small>已有正文</small></div>
            <div><b>{{ progressStats.finished }}</b><small>已定稿</small></div>
            <div><b>{{ fmtNum(progressStats.totalWords) }}</b><small>已写字数</small></div>
          </div>
          <div class="ov-prog-bar-wrap">
            <div class="ov-prog-label">
              <span>首卷前 {{ progressStats.total30 }} 章推进</span>
              <span>{{ progressStats.ch30Written }}/{{ progressStats.total30 }}（{{ progressStats.ch30Pct }}%）</span>
            </div>
            <div class="ov-prog-bar"><i :style="{ width: progressStats.ch30Pct + '%' }"></i></div>
          </div>
          <p class="ov-lead-note">总纲与「写作台 / 伏笔台 / 人物库 / 资料库」同源联动；编辑或导入新版总纲后立即生效。</p>
        </div>
      </div>

      <!-- 六卷争霸进阶条 Roadmap -->
      <div class="ov-roadmap">
        <button
          v-for="(v, idx) in doc.volumes"
          :key="v.index"
          class="ov-road-step"
          :class="{ active: openVol === v.index }"
          :style="{ flex: Math.max(1, v.chapters / 150) }"
          @click="jumpToVol(v.index)"
        >
          <div class="ov-road-top">
            <span class="ov-road-badge">{{ v.name }}</span>
            <span class="ov-road-years">{{ v.from }}—{{ v.to }}</span>
            <span class="ov-road-ch">{{ v.chapters }}章</span>
          </div>
          <div class="ov-road-title">{{ v.title }}</div>
          <div class="ov-road-power">{{ volRoadmapMeta(v, idx).power }}</div>
          <div v-if="volRoadmapMeta(v, idx).weapon" class="ov-road-weapon">{{ volRoadmapMeta(v, idx).weapon }}</div>
        </button>
      </div>

      <!-- ============ ② 六卷争霸 ============ -->
      <div id="ov-vols" class="ov-sec-head">
        <h2 class="sec-title">六卷争霸</h2>
        <span class="badge badge-violet">点卷卡展开 · {{ doc.stats.volumes }} 卷 · {{ doc.stats.stages }} 阶段 · {{ doc.stats.units }} 单元</span>
        <div class="ov-filter-pills">
          <button class="ov-pill" :class="{ active: unitFilter === 'all' }" @click="unitFilter = 'all'">全部单元</button>
          <button v-if="doc.stats.coolUnits" class="ov-pill" :class="{ active: unitFilter === 'cool' }" @click="unitFilter = 'cool'">🔥 爽点 ({{ doc.stats.coolUnits }})</button>
          <button v-if="doc.stats.costUnits" class="ov-pill" :class="{ active: unitFilter === 'cost' }" @click="unitFilter = 'cost'">⚠ 代价 ({{ doc.stats.costUnits }})</button>
          <button v-if="doc.stats.anchorUnits" class="ov-pill" :class="{ active: unitFilter === 'anchor' }" @click="unitFilter = 'anchor'">📜 史锚 ({{ doc.stats.anchorUnits }})</button>
        </div>
      </div>

      <div v-if="!filteredVols.length" class="ov-empty-inline">没有匹配当前筛选条件或关键词的卷 / 单元。</div>
      <div class="ov-vol-grid">
        <div v-for="v in filteredVols" :key="v.index" class="ov-vol" :class="{ open: openVol === v.index || !!qNorm || unitFilter !== 'all' }">
          <button class="ov-vol-head" @click="toggleVol(v.index)">
            <span class="ov-vol-badge">{{ v.name }}</span>
            <span class="ov-vol-name">{{ v.title }}</span>
            <span class="ov-vol-years">{{ v.from }}—{{ v.to }}</span>
            <span class="ov-chip">{{ v.chapters }} 章</span>
            <span class="ov-chip dim">{{ v.stages.length }} 阶段 · {{ unitCountOf(v) }} 单元</span>
            <span class="ov-arrow">{{ openVol === v.index || qNorm || unitFilter !== 'all' ? '▾' : '▸' }}</span>
          </button>
          <p v-if="v.oneLine" class="ov-vol-oneline">“{{ v.oneLine }}”</p>
          <div class="ov-vol-meta">
            <span v-if="v.space" class="ov-route">◈ {{ v.space }}</span>
            <span v-if="v.power" class="ov-power-tag">⚔ {{ v.power }}</span>
          </div>

          <div v-if="openVol === v.index || qNorm || unitFilter !== 'all'" class="ov-vol-body">
            <!-- 1 核心矛盾 -->
            <div v-if="v.core.length && !qNorm && unitFilter === 'all'" class="ov-sec">
              <div class="ov-sec-title"><i>1</i>核心矛盾<small>{{ v.core.length }} 条</small></div>
              <div class="ov-core-list">
                <div v-for="(c, i) in v.core" :key="i" class="ov-core-item">
                  <span class="ov-core-lead">{{ c.lead || '矛盾' }}</span>
                  <span class="ov-core-text" v-html="rich(c.text)"></span>
                </div>
              </div>
              <p v-if="v.coreIntro" class="ov-p">{{ v.coreIntro }}</p>
            </div>

            <!-- 2 阶段总表 -->
            <div v-if="v.stageTable && !qNorm && unitFilter === 'all'" class="ov-sec">
              <div class="ov-sec-title"><i>2</i>阶段总表<small>{{ v.stageTable.rows.length }} 个阶段 · 共 {{ v.chapters }} 章</small></div>
              <div class="ov-table-wrap">
                <table class="ov-table ov-stage-table">
                  <thead>
                    <tr><th v-for="(h, hi) in v.stageTable.headers" :key="hi" v-html="rich(h)"></th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="(r, ri) in v.stageTable.rows" :key="ri">
                      <td v-for="(c, ci) in r" :key="ci" v-html="rich(c)"></td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <!-- 3 阶段与剧情单元 -->
            <div class="ov-sec">
              <div class="ov-sec-title">
                <i>3</i>阶段与剧情单元
                <small>{{ v.stages.length }} 阶段 · {{ unitCountOf(v) }} 单元</small>
                <span class="ov-stage-tools">
                  <button class="ov-mini-btn" @click="expandAllStages(v)">展开本卷阶段</button>
                  <button class="ov-mini-btn" @click="collapseAllStages(v)">全部收起</button>
                </span>
              </div>
              <div class="ov-stages">
                <template v-for="s in v.stages" :key="s.no">
                  <div v-if="stageUnits(s).length || (unitFilter === 'all' && !qNorm)" class="ov-stage" :class="{ open: isStageOpen(v.index, s.no) }">
                    <button class="ov-stage-head" @click="toggleStage(v.index, s.no)">
                      <span class="ov-stage-no">阶段{{ s.no }}</span>
                      <span class="ov-stage-name">{{ s.name }}</span>
                      <span class="ov-stage-range">第 {{ s.from }}—{{ s.to }} 章（{{ s.to - s.from + 1 }} 章）</span>
                      <span class="ov-chip dim">{{ stageUnits(s).length }} 单元</span>
                      <span class="ov-arrow">{{ isStageOpen(v.index, s.no) ? '▾' : '▸' }}</span>
                    </button>
                    <p v-if="s.task" class="ov-stage-task"><b>阶段任务</b>{{ s.task }}</p>
                    <div v-if="isStageOpen(v.index, s.no)" class="ov-units">
                      <div v-for="u in stageUnits(s)" :key="u.code" class="ov-unit">
                        <div class="ov-unit-head">
                          <span class="ov-unit-code">{{ u.code }}</span>
                          <span class="ov-unit-name">{{ u.name }}</span>
                          <span v-if="u.fields.some((f) => f.k === '爽点')" class="ov-uflag flag-cool">爽点</span>
                          <span v-if="u.fields.some((f) => f.k === '代价')" class="ov-uflag flag-cost">代价</span>
                          <span v-if="u.fields.some((f) => f.k === '史锚')" class="ov-uflag flag-hist">史锚</span>
                          <span class="ov-unit-range">第 {{ u.from }}—{{ u.to }} 章 · {{ u.to - u.from + 1 }} 章</span>
                        </div>
                        <div class="ov-fields">
                          <template v-for="(f, fi) in u.fields" :key="fi">
                            <div v-if="f.k === '情节'" class="ov-field f-plot">
                              <span class="ov-flabel">情节</span>
                              <p class="ov-ftext" :class="{ clamp3: !isUnitOpen(v.index, u.code) }" v-html="rich(f.v)"></p>
                              <button class="ov-more" @click="toggleUnit(v.index, u.code)">{{ isUnitOpen(v.index, u.code) ? '收起' : '展开' }}</button>
                            </div>
                            <div v-else class="ov-field" :class="fieldClass(f.k)">
                              <span class="ov-flabel">{{ f.k }}</span>
                              <p class="ov-ftext" v-html="rich(f.v)"></p>
                            </div>
                          </template>
                        </div>
                      </div>
                    </div>
                  </div>
                </template>
              </div>
            </div>

            <!-- 4 卷末结算 -->
            <div v-if="v.ending && v.ending.rows.length && !qNorm && unitFilter === 'all'" class="ov-sec">
              <div class="ov-sec-title"><i>4</i>卷末结算<small>赢了什么 · 输了什么 · 改变了什么 · 下卷张力</small></div>
              <div class="ov-ending-grid">
                <div v-for="(r, ri) in v.ending.rows" :key="ri" class="ov-ending-card" :class="'end-' + ri">
                  <div class="ov-ending-k">{{ r[0] }}</div>
                  <div class="ov-ending-v" v-html="rich(r[1])"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ============ ③ 首卷 30 章 ============ -->
      <div id="ov-chs" class="ov-sec-head">
        <h2 class="sec-title">首卷 30 章 · 爆款分章细纲</h2>
        <span class="badge badge-gold">黄金 3 章三连暴击 · 十日绝境步步反杀</span>
        <div class="ov-filter-pills">
          <button class="ov-pill" :class="{ active: groupFilter === 'all' }" @click="groupFilter = 'all'">全部 ({{ doc.chapters30.length }})</button>
          <button v-for="g in groups30View" :key="g.name" class="ov-pill" :class="{ active: groupFilter === g.name }" @click="groupFilter = g.name">
            {{ g.name }} ({{ g.from }}—{{ g.to }})
          </button>
        </div>
      </div>

      <div v-if="!visibleGroups30.length" class="ov-empty-inline">没有匹配当前关键词的章节细纲。</div>
      <div class="ov-groups">
        <template v-for="g in visibleGroups30" :key="g.name">
          <div class="ov-group-head">
            <span class="ov-group-name">{{ g.name }}</span>
            <span class="ov-chip">第 {{ g.from }}—{{ g.to }} 章</span>
            <span v-if="g.func" class="ov-group-meta">{{ g.func }}</span>
            <span v-if="g.mood" class="ov-group-mood">情绪：{{ g.mood }}</span>
          </div>
          <div class="ov-ch-grid">
            <button
              v-for="c in chsInGroup(g)"
              :key="c.no"
              class="ov-ch-card"
              :class="{ active: selCh === c.no, gold: c.no <= 3, written: sysNo.get(c.no) && countWords(sysNo.get(c.no).content) > 0 }"
              @click="toggleCh(c.no)"
            >
              <div class="ov-ch-top">
                <span class="ov-ch-no">第{{ c.no }}章</span>
                <span v-if="c.no <= 3" class="ov-gold-tag">黄金3章</span>
              </div>
              <span class="ov-ch-name">{{ c.title }}</span>
              <div class="ov-ch-dots">
                <i v-if="chHas(c, '爽点')" class="dot-cool" title="含爽点">爽</i>
                <i v-if="chHas(c, '人情锚点')" class="dot-warm" title="含人情锚点">情</i>
                <i v-if="chHas(c, '痛点')" class="dot-pain" title="含痛点">痛</i>
                <i v-if="chHas(c, '史锚')" class="dot-hist" title="含史锚">史</i>
              </div>
              <span class="ov-ch-words">
                <template v-if="sysNo.get(c.no)">{{ fmtNum(countWords(sysNo.get(c.no).content)) }} 字 · {{ sysNo.get(c.no).status }}</template>
                <template v-else>未建章节</template>
              </span>
            </button>
          </div>
        </template>
      </div>

      <div v-if="selChapter" class="panel ov-ch-detail">
        <div class="ov-ch-detail-head">
          <h3>
            <span class="ov-ch-detail-no">第{{ selChapter.no }}章</span>
            {{ selChapter.title }}
            <span v-if="selChapter.no <= 3" class="badge badge-gold">开篇黄金3章</span>
          </h3>
          <div class="acts">
            <button class="btn btn-sm" @click="stepCh(-1)">← 上一章</button>
            <button class="btn btn-sm" @click="stepCh(1)">下一章 →</button>
            <button class="btn btn-sm btn-neon" @click="goWrite(selChapter.no)">去写作台写这一章 →</button>
            <button class="btn btn-sm" @click="selCh = null">收起</button>
          </div>
        </div>
        <div class="ov-fields">
          <div v-for="(f, i) in selChapter.fields" :key="i" class="ov-field" :class="fieldClass(f.k)">
            <span class="ov-flabel">{{ f.k }}</span>
            <p class="ov-ftext" v-html="rich(f.v)"></p>
          </div>
        </div>
      </div>

      <!-- ============ ④ 名场面 & 跨卷伏笔 ============ -->
      <template v-if="doc.highlights.length || doc.foreshadows.length">
        <div id="ov-drama" class="ov-sec-head">
          <h2 class="sec-title">名场面 & 跨卷伏笔</h2>
          <span v-if="doc.highlights.length" class="badge badge-pink">{{ doc.highlights.length }} 个 S 级红果名场面</span>
          <span v-if="doc.foreshadows.length" class="badge badge-violet">{{ doc.foreshadows.length }} 条跨卷长线伏笔</span>
          <router-link class="ov-lead-link" to="/foreshadow">去伏笔台 →</router-link>
        </div>

        <div v-if="filteredHighlights.length" class="ov-highlight-grid">
          <div v-for="h in filteredHighlights" :key="h.code" class="ov-hl-card">
            <div class="ov-hl-head">
              <span class="ov-hl-code">{{ h.code }}</span>
              <span class="ov-hl-title">{{ h.title }}</span>
              <span class="ov-hl-pos">{{ h.pos }}</span>
            </div>
            <p class="ov-hl-visual">{{ h.visual }}</p>
            <div v-if="h.quote" class="ov-hl-quote">{{ h.quote }}</div>
          </div>
        </div>

        <div v-if="filteredForeshadows.length" class="ov-fs-wrap panel">
          <div class="ov-sec-title" style="margin-bottom:10px">
            <i>F</i>跨卷伏笔台账（F01—F15）<small>联动系统「伏笔台」状态比对</small>
          </div>
          <div class="ov-table-wrap">
            <table class="ov-table">
              <thead>
                <tr>
                  <th>编号</th>
                  <th>伏笔</th>
                  <th>埋设</th>
                  <th>回响</th>
                  <th>回收</th>
                  <th>伏笔台状态</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="f in filteredForeshadows" :key="f.code">
                  <td><code class="ov-fs-code">{{ f.code }}</code></td>
                  <td><strong>{{ f.title }}</strong></td>
                  <td>{{ f.plant }}</td>
                  <td>{{ f.echo }}</td>
                  <td>{{ f.payoff }}</td>
                  <td>
                    <span v-if="sysForeshadowStatus(f)" class="ov-chip" :class="{ dim: sysForeshadowStatus(f) === '已回收' }">{{ sysForeshadowStatus(f) }}</span>
                    <span v-else class="hint">—</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>

      <!-- ============ ⑤ 史实与科技路线 ============ -->
      <template v-if="histTabs.length">
        <div id="ov-history" class="ov-sec-head">
          <h2 class="sec-title">史实与科技 · 考据速查</h2>
          <span class="badge" :class="doc.ruleMode === 'tech' ? 'badge-gold' : 'badge-cyan'">
            {{ doc.ruleMode === 'tech' ? '渐进工艺与实业护栏' : '历史考据护栏' }}
          </span>
          <div class="ov-filter-pills">
            <button v-for="ht in histTabs" :key="ht.id" class="ov-pill" :class="{ active: histTab === ht.id }" @click="histTab = ht.id">{{ ht.label }}</button>
          </div>
        </div>

        <div class="panel ov-hist-panel">
          <!-- 史实年表 -->
          <template v-if="histTab === 'timeline' && doc.histTimeline">
            <div v-if="doc.dontWrites.length" :class="doc.ruleMode === 'tech' ? 'ov-tech-box' : 'ov-warn-box'">
              <div :class="doc.ruleMode === 'tech' ? 'ov-tech-title' : 'ov-warn-title'">
                {{ doc.ruleMode === 'tech' ? '⚡ ' : '⛔ ' }}{{ doc.ruleTitle || '创作原则' }}
              </div>
              <ul>
                <li v-for="(dw, di) in doc.dontWrites" :key="di" v-html="rich(dw)"></li>
              </ul>
            </div>
            <div v-if="doc.timeNotes.length" class="ov-quote" style="margin-bottom:12px">
              <p v-for="(tn, ti) in doc.timeNotes" :key="ti" v-html="rich(tn)"></p>
            </div>
            <div class="ov-table-wrap">
              <table class="ov-table">
                <thead><tr><th v-for="(h, hi) in doc.histTimeline.headers" :key="hi" v-html="rich(h)"></th></tr></thead>
                <tbody>
                  <tr v-for="(r, ri) in filterTableRows(doc.histTimeline.rows)" :key="ri">
                    <td v-for="(c, ci) in r" :key="ci" v-html="rich(c)"></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <!-- 历史人物法律条文 -->
          <template v-else-if="histTab === 'people' && doc.histPeople">
            <div class="ov-table-wrap">
              <table class="ov-table ov-people-table">
                <thead><tr><th v-for="(h, hi) in doc.histPeople.headers" :key="hi" v-html="rich(h)"></th></tr></thead>
                <tbody>
                  <tr v-for="(r, ri) in filterTableRows(doc.histPeople.rows)" :key="ri">
                    <td v-for="(c, ci) in r" :key="ci" :class="{ 'ov-td-ban': ci === r.length - 1 }" v-html="rich(c)"></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <!-- 技术硬边界 -->
          <template v-else-if="histTab === 'hard'">
            <div v-for="(tb, ti) in doc.hardTables" :key="ti" class="ov-hard-block">
              <div class="ov-sec-title" style="margin-bottom:8px">
                <i>{{ ti + 1 }}</i>{{ tb.label }}
              </div>
              <div class="ov-table-wrap">
                <table class="ov-table">
                  <thead><tr><th v-for="(h, hi) in tb.headers" :key="hi" v-html="rich(h)"></th></tr></thead>
                  <tbody>
                    <tr v-for="(r, ri) in filterTableRows(tb.rows)" :key="ri">
                      <td v-for="(c, ci) in r" :key="ci" :class="{ 'ov-td-ban': /禁区|不能|暂不突破/.test(tb.label) && ci === 0, 'ov-td-ok': /攀爬表/.test(tb.label) && ci === 0 }" v-html="rich(c)"></td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </template>

          <!-- 禁用词替换表 -->
          <template v-else-if="histTab === 'banned' && doc.bannedWords">
            <div class="ov-table-wrap">
              <table class="ov-table">
                <thead><tr><th v-for="(h, hi) in doc.bannedWords.headers" :key="hi" v-html="rich(h)"></th></tr></thead>
                <tbody>
                  <tr v-for="(r, ri) in filterTableRows(doc.bannedWords.rows)" :key="ri">
                    <td class="ov-td-ban" v-html="rich(r[0])"></td>
                    <td class="ov-td-ok" v-html="rich(r[1])"></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <!-- 数据核对表 -->
          <template v-else-if="histTab === 'data'">
            <div class="ov-data-grid">
              <div v-for="(tb, ti) in doc.dataTables" :key="ti" class="ov-data-card">
                <div class="ov-data-title">{{ tb.label }}</div>
                <div class="ov-table-wrap">
                  <table class="ov-table">
                    <thead><tr><th v-for="(h, hi) in tb.headers" :key="hi" v-html="rich(h)"></th></tr></thead>
                    <tbody>
                      <tr v-for="(r, ri) in filterTableRows(tb.rows)" :key="ri">
                        <td v-for="(c, ci) in r" :key="ci" v-html="rich(c)"></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </template>
        </div>
      </template>

      <!-- ============ ⑥ 总纲全文 · 按编浏览 ============ -->
      <div id="ov-parts" class="ov-sec-head">
        <h2 class="sec-title">总纲全文 · 按编浏览</h2>
        <span class="badge badge-dim">{{ doc.stats.parts }} 编 · {{ doc.stats.tables }} 张表 · {{ fmtNum(doc.stats.chars) }} 字</span>
        <span class="ov-stage-tools">
          <button class="ov-mini-btn" @click="setAllParts(true)">展开全部</button>
          <button class="ov-mini-btn" @click="setAllParts(false)">收起全部</button>
        </span>
      </div>
      <div class="ov-parts">
        <div v-for="p in doc.parts" :key="p.no" class="panel ov-part" :class="{ open: !!openParts[p.no] }">
          <button class="ov-part-head" @click="togglePart(p.no)">
            <span class="ov-part-no">第{{ p.noCn }}编</span>
            <span class="ov-part-name">{{ p.title }}</span>
            <span class="ov-part-meta">{{ partMeta(p) }}</span>
            <span class="ov-arrow">{{ openParts[p.no] ? '▾' : '▸' }}</span>
          </button>
          <div v-if="partChips(p).length" class="ov-part-chips">
            <span v-for="c in partChips(p)" :key="c" class="chip" :class="{ 'chip-hot': openParts[p.no] }">{{ c }}</span>
          </div>
          <div v-if="openParts[p.no]" class="ov-part-body">
            <template v-if="p.kind === 'volumes'">
              <div class="ov-visual-hint">
                <span>这一编是「六卷争霸」的完整原文（{{ doc.stats.volumes }} 卷 · {{ doc.stats.stages }} 阶段 · {{ doc.stats.units }} 个单元），已在上方用卷卡逐层可视化。</span>
                <button class="btn btn-sm btn-neon" @click="scrollTo('ov-vols')">↑ 回到六卷争霸</button>
              </div>
            </template>
            <template v-else-if="p.kind === 'chapters'">
              <div class="ov-visual-hint">
                <span>这一编是首卷 30 章爆款细纲，已在上方「首卷 30 章」可视化。</span>
                <button class="btn btn-sm btn-neon" @click="scrollTo('ov-chs')">↑ 回到 30 章细纲</button>
              </div>
            </template>
            <template v-else>
              <div v-for="s in p.sections" :key="s.title" class="ov-article">
                <h3 class="ov-article-title">{{ s.title }}</h3>
                <template v-for="(b, bi) in s.blocks" :key="bi">
                  <p v-if="b.t === 'p'" class="ov-p" :class="{ 'ov-p-bold': /^\*\*[^*]+\*\*[：:]?$/.test(b.v) }" v-html="rich(b.v)"></p>
                  <div v-else-if="b.t === 'quote'" class="ov-quote">
                    <p v-for="(q, qi) in b.lines" :key="qi" v-html="rich(q)"></p>
                  </div>
                  <ul v-else-if="b.t === 'ul'" class="ov-list">
                    <li v-for="(it, ii) in b.items" :key="ii" v-html="rich(it)"></li>
                  </ul>
                  <ol v-else-if="b.t === 'ol'" class="ov-list ov-ol">
                    <li v-for="(it, ii) in b.items" :key="ii" v-html="rich(it)"></li>
                  </ol>
                  <div v-else-if="b.t === 'table'" class="ov-table-wrap">
                    <table class="ov-table">
                      <thead>
                        <tr><th v-for="(h, hi) in b.headers" :key="hi" v-html="rich(h)"></th></tr>
                      </thead>
                      <tbody>
                        <tr v-for="(r, ri) in b.rows" :key="ri">
                          <td v-for="(cell, ci) in r" :key="ci" v-html="rich(cell)"></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <figure v-else-if="b.t === 'figure'" class="ov-figure">
                    <img v-if="!brokenFigs[b.file]" :src="figUrl(b.file)" :alt="b.caption" loading="lazy" @error="brokenFigs[b.file] = true" />
                    <div v-else class="ov-fig-missing">（图片未找到：{{ b.src }}）</div>
                    <figcaption>{{ b.caption }}</figcaption>
                  </figure>
                </template>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- ============ ⑦ 其他大纲资料 ============ -->
      <template v-if="otherItems.length">
        <div id="ov-other" class="ov-sec-head">
          <h2 class="sec-title">其他大纲资料</h2>
          <span class="badge badge-dim">{{ otherItems.length }} 条 · 历史备份或摘自总纲</span>
        </div>
        <div class="ov-other-grid">
          <div v-for="it in otherItems" :key="it.id" class="panel ov-other-card">
            <div class="ov-other-head">
              <h3 class="card-title">{{ it.title }}</h3>
              <div class="ov-other-actions">
                <button class="btn btn-sm" @click="openOther[it.id] = !openOther[it.id]">{{ openOther[it.id] ? '收起' : '展开全文' }}</button>
                <button class="btn btn-sm btn-ai" @click="openEdit(it)">✎ 编辑</button>
              </div>
            </div>
            <div v-if="it.source || it.note" class="hint">{{ it.source }}<template v-if="it.source && it.note"> · </template>{{ it.note }}</div>
            <p v-if="!openOther[it.id]" class="card-desc clamp">{{ it.excerpt }}</p>
            <div v-else class="ov-other-full">
              <p v-for="(ln, li) in String(it.excerpt || '').split('\n')" :key="li" class="ov-p">{{ ln }}</p>
            </div>
          </div>
        </div>
      </template>

      <!-- ============ 编辑原文（全屏） ============ -->
      <div v-if="editOpen" class="modal-mask" @click.self="closeEdit">
        <div class="modal ov-editor-modal" role="dialog" aria-modal="true">
          <div class="modal-head">
            <h2>✎ 编辑大纲原文 · {{ editItem ? editItem.title : '' }}</h2>
            <button class="icon-btn" title="关闭 (Esc)" @click="closeEdit">✕</button>
          </div>
          <div class="modal-body ov-editor-body">
            <div class="hint">
              直接改 Markdown 原文；保存后自动重新解析可视化。结构标记：<code># 第一编　标题</code> / <code>## 卷一　卷名（1622—1625｜200章）</code> / <code>> 争霸体量：</code> / <code>### 阶段一　名称（第1—18章）</code> / <code>**1-1　单元名（第1—10章）**</code>（含 <code>爽点：/ 史锚：/ 兑付：/ 钩子：/ 伏笔：/ 代价：</code>）/ <code>## 第1章　遗物</code>。
            </div>
            <textarea v-model="editText" class="ov-editor" spellcheck="false"></textarea>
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
