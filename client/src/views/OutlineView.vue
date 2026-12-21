<script setup>
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { parseOutline } from '../outlineParserV6.js';
import { fmtNum, countWords } from '../utils.js';

const store = useAppStore();
const router = useRouter();

/* ---------------- 大纲资料：分类「大纲」或直接摘自「总纲 x.x」的条目 ---------------- */
const isOutlineRelated = (x) => x.category === '大纲' || /^总纲\s*\d/.test(String(x.source || ''));
const outlineLibs = computed(() => store.library.filter(isOutlineRelated));
const mainItem = computed(() => {
  const v6 = outlineLibs.value.filter((x) => /^#\s+第[一二三四五六七八九十]+编/m.test(x.excerpt || ''));
  const pool = v6.length ? v6 : outlineLibs.value;
  return pool.slice().sort((a, b) => (b.excerpt || '').length - (a.excerpt || '').length)[0] || null;
});
const otherItems = computed(() => outlineLibs.value.filter((x) => !mainItem.value || x.id !== mainItem.value.id));
const doc = computed(() => (mainItem.value ? parseOutline(mainItem.value.excerpt || '') : null));

const heading = computed(() => {
  const t = (mainItem.value && mainItem.value.title) || '总纲';
  const m = t.match(/^(《.+?》)(.*)$/);
  return m ? { book: m[1], sub: m[2].trim() || '总纲' } : { book: '', sub: t };
});

const TABS_ALL = [
  { id: 'ov-vols', label: '六卷总览' },
  { id: 'ov-chs', label: '首卷 30 章' },
  { id: 'ov-parts', label: '总纲全文（按编）' },
  { id: 'ov-other', label: '其他大纲资料' },
];
const tabs = computed(() => TABS_ALL.filter((t) => t.id !== 'ov-other' || otherItems.value.length));
const activeTab = ref('ov-vols');
function scrollTo(id) {
  activeTab.value = id;
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------------- 六卷：卷 / 阶段 / 单元 展开状态 ---------------- */
const openVol = ref(1);
const openStage = ref({});
const unitOpen = ref({});
const stageKey = (vIdx, sNo) => `${vIdx}-${sNo}`;
const isStageOpen = (vIdx, sNo) => !!openStage.value[stageKey(vIdx, sNo)];
function toggleStage(vIdx, sNo) {
  const k = stageKey(vIdx, sNo);
  openStage.value = { ...openStage.value, [k]: !openStage.value[k] };
}
function toggleVol(i) {
  openVol.value = openVol.value === i ? null : i;
}
const unitKey = (vIdx, code) => `${vIdx}-${code}`;
const isUnitOpen = (vIdx, code) => !!unitOpen.value[unitKey(vIdx, code)];
function toggleUnit(vIdx, code) {
  const k = unitKey(vIdx, code);
  unitOpen.value = { ...unitOpen.value, [k]: !unitOpen.value[k] };
}
const unitCountOf = (v) => v.stages.reduce((n, s) => n + s.units.length, 0);

/* ---------------- 首卷 30 章 ---------------- */
const selCh = ref(1);
const selChapter = computed(() => (doc.value ? doc.value.chapters30.find((c) => c.no === selCh.value) || null : null));
const groups30View = computed(() => {
  if (!doc.value) return [];
  return doc.value.groups30.length ? doc.value.groups30 : [{ name: '首卷 30 章', from: 1, to: 999, func: '', mood: '' }];
});
const chsInGroup = (g) => (doc.value ? doc.value.chapters30.filter((c) => c.no >= g.from && c.no <= g.to) : []);
const sysNo = computed(() => {
  const map = new Map();
  for (const c of store.chapters) {
    const m = String(c.title || '').match(/^第\s*(\d+)\s*章/);
    if (m) map.set(Number(m[1]), c);
  }
  return map;
});
function toggleCh(no) {
  selCh.value = selCh.value === no ? null : no;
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

/* ---------------- 总纲全文 · 按编 ---------------- */
const openParts = ref({ 1: true });
function togglePart(no) {
  openParts.value = { ...openParts.value, [no]: !openParts.value[no] };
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

/* ---------------- 内联渲染（转义后再处理 **粗体** / `code`） ---------------- */
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function rich(text) {
  return escHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}
const brokenFigs = ref({});
const figUrl = (file) => `/outline-assets/${encodeURIComponent(file || '')}`;
const FIELD_CLASS = {
  情节: 'f-plot', 兑付: 'f-pay', 钩子: 'f-hook', 伏笔: 'f-seed', 代价: 'f-cost',
  功能: 'f-func', 人情锚点: 'f-warm', 痛点: 'f-pain', 爽点: 'f-cool',
};
function fieldClass(k) {
  return FIELD_CLASS[k] || 'f-other';
}

/* 默认展开：卷一 + 该卷第一阶段；选第 1 章 */
watch(
  doc,
  (d) => {
    if (!d || !d.volumes.length) return;
    if (openVol.value == null) openVol.value = d.volumes[0].index;
    const v0 = d.volumes.find((v) => v.index === openVol.value) || d.volumes[0];
    openStage.value = {};
    if (v0 && v0.stages.length) openStage.value = { [stageKey(v0.index, v0.stages[0].no)]: true };
    if (!d.chapters30.some((c) => c.no === selCh.value)) selCh.value = d.chapters30.length ? d.chapters30[0].no : null;
  },
  { immediate: true }
);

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
    // 乐观更新：直接改 store 里的条目，页面立即重新解析并可关闭弹窗（云端库刷新慢也不挡手）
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
    <!-- 空状态 -->
    <div v-if="!mainItem" class="empty">
      <div class="em-ico">▦</div>
      <h3>还没有大纲资料</h3>
      <p>去「资料库」上传总纲（.md / .docx / .txt，分类选「大纲」），这里会自动解析成可视化页面。</p>
      <router-link class="btn btn-neon" to="/library">去资料库</router-link>
    </div>

    <template v-else>
      <!-- ============ Hero ============ -->
      <div class="panel ov-hero">
        <div class="ov-hero-main">
          <div class="eyebrow">OUTLINE · 总纲可视化 · 六卷 1040 章 · 31 阶段 · 89 剧情单元</div>
          <h1 class="ov-title">{{ heading.book }}<span class="ov-title-sub">{{ heading.sub }}</span></h1>
          <div class="ov-hero-tags">
            <span class="badge badge-cyan">{{ doc.stats.parts }} 编</span>
            <span class="badge badge-violet">{{ doc.stats.volumes }} 卷 · {{ doc.stats.totalChapters }} 章</span>
            <span class="badge badge-gold">{{ doc.stats.stages }} 阶段 · {{ doc.stats.units }} 剧情单元</span>
            <span class="badge badge-green">{{ doc.stats.chapters30 }} 章细纲</span>
            <span class="badge badge-dim">{{ doc.stats.tables }} 张表 · {{ doc.stats.figures }} 张图</span>
          </div>
        </div>
        <div class="ov-hero-side">
          <div class="ov-kpis">
            <div class="ov-kpi"><b>{{ doc.stats.parts }}</b><small>编</small></div>
            <div class="ov-kpi"><b>{{ doc.stats.volumes }}</b><small>卷</small></div>
            <div class="ov-kpi"><b>{{ doc.stats.stages }}</b><small>阶段</small></div>
            <div class="ov-kpi"><b>{{ doc.stats.units }}</b><small>剧情单元</small></div>
            <div class="ov-kpi"><b>{{ doc.stats.chapters30 }}</b><small>章细纲</small></div>
            <div class="ov-kpi"><b>{{ fmtNum(doc.stats.chars) }}</b><small>字</small></div>
          </div>
          <div class="ov-hero-actions">
            <span class="hint">来源：{{ mainItem.source || mainItem.title }}</span>
            <button class="btn btn-ai" @click="openEdit(mainItem)">✎ 编辑大纲原文</button>
          </div>
        </div>
      </div>

      <!-- 锚点导航（吸顶） -->
      <div class="ov-tabs">
        <button v-for="t in tabs" :key="t.id" class="ov-tab" :class="{ active: activeTab === t.id }" @click="scrollTo(t.id)">{{ t.label }}</button>
        <span class="ov-tabs-note">{{ doc.stats.tables }} 表{{ doc.stats.figures ? ' · ' + doc.stats.figures + ' 图' : '' }} · {{ fmtNum(doc.stats.chars) }} 字</span>
      </div>

      <!-- ============ 六卷总览 ============ -->
      <div id="ov-vols" class="ov-sec-head">
        <h2 class="sec-title">六卷总览</h2>
        <span class="badge badge-violet">点卷卡展开 · {{ doc.stats.volumes }} 卷 · {{ doc.stats.stages }} 阶段 · {{ doc.stats.units }} 个剧情单元</span>
        <span class="hint">每卷：核心矛盾 → 阶段总表 → 阶段与单元（情节 / 兑付 / 钩子 / 伏笔 / 代价）→ 卷末结算</span>
      </div>
      <div class="ov-vol-grid">
        <div v-for="v in doc.volumes" :key="v.index" class="ov-vol" :class="{ open: openVol === v.index }">
          <button class="ov-vol-head" @click="toggleVol(v.index)">
            <span class="ov-vol-badge">{{ v.name }}</span>
            <span class="ov-vol-name">{{ v.title }}</span>
            <span class="ov-vol-years">{{ v.from }}—{{ v.to }}</span>
            <span class="ov-chip">{{ v.chapters }} 章</span>
            <span class="ov-chip dim">{{ v.stages.length }} 阶段 · {{ unitCountOf(v) }} 单元</span>
            <span class="ov-arrow">{{ openVol === v.index ? '▾' : '▸' }}</span>
          </button>
          <p v-if="v.oneLine" class="ov-vol-oneline">“{{ v.oneLine }}”</p>
          <div v-if="v.space" class="ov-vol-meta"><span class="ov-route">◈ {{ v.space }}</span></div>

          <div v-if="openVol === v.index" class="ov-vol-body">
            <!-- 1 核心矛盾 -->
            <div class="ov-sec">
              <div class="ov-sec-title"><i>1</i>核心矛盾<small>{{ v.core.length }} 条</small></div>
              <div class="ov-core-list">
                <div v-for="(c, i) in v.core" :key="i" class="ov-core-item">
                  <span class="ov-core-lead">{{ c.lead || '矛盾' }}</span>
                  <span class="ov-core-text">{{ c.text }}</span>
                </div>
              </div>
              <p v-if="v.coreIntro" class="ov-p">{{ v.coreIntro }}</p>
            </div>

            <!-- 2 阶段总表 -->
            <div v-if="v.stageTable" class="ov-sec">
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
              <div class="ov-sec-title"><i>3</i>阶段与剧情单元<small>{{ v.stages.length }} 阶段 · {{ unitCountOf(v) }} 单元 · 点阶段展开 / 收起</small></div>
              <div class="ov-stages">
                <div v-for="s in v.stages" :key="s.no" class="ov-stage" :class="{ open: isStageOpen(v.index, s.no) }">
                  <button class="ov-stage-head" @click="toggleStage(v.index, s.no)">
                    <span class="ov-stage-no">阶段{{ s.no }}</span>
                    <span class="ov-stage-name">{{ s.name }}</span>
                    <span class="ov-stage-range">第 {{ s.from }}—{{ s.to }} 章（{{ s.to - s.from + 1 }} 章）</span>
                    <span class="ov-chip dim">{{ s.units.length }} 单元</span>
                    <span class="ov-arrow">{{ isStageOpen(v.index, s.no) ? '▾' : '▸' }}</span>
                  </button>
                  <p v-if="s.task" class="ov-stage-task"><b>阶段任务</b>{{ s.task }}</p>
                  <div v-if="isStageOpen(v.index, s.no)" class="ov-units">
                    <div v-for="u in s.units" :key="u.code" class="ov-unit">
                      <div class="ov-unit-head">
                        <span class="ov-unit-code">{{ u.code }}</span>
                        <span class="ov-unit-name">{{ u.name }}</span>
                        <span class="ov-unit-range">第 {{ u.from }}—{{ u.to }} 章 · {{ u.to - u.from + 1 }} 章</span>
                      </div>
                      <div class="ov-fields">
                        <template v-for="(f, fi) in u.fields" :key="fi">
                          <div v-if="f.k === '情节'" class="ov-field f-plot">
                            <span class="ov-flabel">情节</span>
                            <p class="ov-ftext" :class="{ clamp3: !isUnitOpen(v.index, u.code) }">{{ f.v }}</p>
                            <button class="ov-more" @click="toggleUnit(v.index, u.code)">{{ isUnitOpen(v.index, u.code) ? '收起' : '展开全文' }}</button>
                          </div>
                          <div v-else class="ov-field" :class="fieldClass(f.k)">
                            <span class="ov-flabel">{{ f.k }}</span>
                            <p class="ov-ftext">{{ f.v }}</p>
                          </div>
                        </template>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 4 卷末结算 -->
            <div v-if="v.ending && v.ending.rows.length" class="ov-sec">
              <div class="ov-sec-title"><i>4</i>卷末结算<small>赢了什么 · 输了什么 · 改变了什么 · 下卷张力</small></div>
              <div class="ov-ending-grid">
                <div v-for="(r, ri) in v.ending.rows" :key="ri" class="ov-ending-card" :class="'end-' + ri">
                  <div class="ov-ending-k">{{ r[0] }}</div>
                  <div class="ov-ending-v">{{ r[1] }}</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ============ 首卷 30 章 ============ -->
      <div id="ov-chs" class="ov-sec-head">
        <h2 class="sec-title">首卷 30 章 · 分章细纲</h2>
        <span class="badge badge-cyan">前三十章决定一本书的生死 · 前十章不许赢，只许扛</span>
        <span class="hint">点章节卡看细纲：功能 / 情节 / 人情锚点 / 痛点 / 爽点 / 钩子</span>
      </div>
      <div class="ov-groups">
        <template v-for="g in groups30View" :key="g.name">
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
              :class="{ active: selCh === c.no }"
              @click="toggleCh(c.no)"
            >
              <span class="ov-ch-no">第{{ c.no }}章</span>
              <span class="ov-ch-name">{{ c.title }}</span>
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
          <h3><span class="ov-ch-detail-no">第{{ selChapter.no }}章</span>{{ selChapter.title }}</h3>
          <div class="acts">
            <button class="btn btn-sm btn-neon" @click="goWrite(selChapter.no)">去写作台写这一章 →</button>
            <button class="btn btn-sm" @click="selCh = null">收起</button>
          </div>
        </div>
        <div class="ov-fields">
          <div v-for="(f, i) in selChapter.fields" :key="i" class="ov-field" :class="fieldClass(f.k)">
            <span class="ov-flabel">{{ f.k }}</span>
            <p class="ov-ftext">{{ f.v }}</p>
          </div>
        </div>
      </div>

      <!-- ============ 总纲全文 · 按编 ============ -->
      <div id="ov-parts" class="ov-sec-head">
        <h2 class="sec-title">总纲全文 · 按编浏览</h2>
        <span class="badge badge-dim">{{ doc.stats.parts }} 编 · {{ doc.stats.tables }} 张表 · {{ fmtNum(doc.stats.chars) }} 字</span>
        <span class="hint">第 1/2/3/6 编全文（含表格）· 第 4/5 编已在上方可视化</span>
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
                <span>这一编是「六卷总览」的完整原文（{{ doc.stats.volumes }} 卷 · {{ doc.stats.stages }} 阶段 · {{ doc.stats.units }} 个单元），已在上方用卷卡逐层可视化。</span>
                <button class="btn btn-sm btn-neon" @click="scrollTo('ov-vols')">↑ 回到六卷总览</button>
              </div>
            </template>
            <template v-else-if="p.kind === 'chapters'">
              <div class="ov-visual-hint">
                <span>这一编是首卷 30 章细纲（三十章分布 + 第1—30章），已在上方「首卷 30 章」可视化。</span>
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

      <!-- ============ 其他大纲资料 ============ -->
      <template v-if="otherItems.length">
        <div id="ov-other" class="ov-sec-head">
          <h2 class="sec-title">其他大纲资料</h2>
          <span class="badge badge-dim">{{ otherItems.length }} 条 · 分类「大纲」或摘自总纲</span>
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
              直接改 Markdown 原文；保存后自动重新解析可视化。请保持结构标记：<code># 第一编　标题</code> / <code>## 卷一　卷名（1622—1625｜200章）</code> / <code>### 阶段一　名称（第1—18章）</code> / <code>**1-1　单元名（第1—10章）**</code> / <code>## 第1章　遗物</code> / 表格 <code>| 列 | 列 |</code>。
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
