<script setup>
import { ref, computed } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { splitTags } from '../utils.js';

const store = useAppStore();
const router = useRouter();
const q = ref('');
const f = ref('全部');
const FILTERS = ['全部', '故事线', '史实背景'];
const syncing = ref(false);
const syncNote = ref('');

const SOURCE_BADGE = { 正文: 'badge-green', 摘要: 'badge-violet', 史实: 'badge-gold', 手动: 'badge-cyan' };
const SOURCE_LABEL = { 正文: '正文提取', 摘要: '据摘要', 史实: '史实', 手动: '手动' };

const isStory = (t) => t.source === '正文' || t.source === '摘要';
const kw = computed(() => q.value.trim().toLowerCase());
const match = (t) =>
  !kw.value || ['title', 'date', 'place', 'characters', 'content'].some((k) => String(t[k] || '').toLowerCase().includes(kw.value));

const all = computed(() => store.timeline);
const storyCount = computed(() => all.value.filter(isStory).length);
const bgCount = computed(() => all.value.length - storyCount.value);

// 故事线：跟着正文走 —— 按章节顺序排，同章按同步写入顺序
const storyEvents = computed(() => {
  const orderOf = new Map(store.chapters.map((c, i) => [c.id, i]));
  return all.value
    .filter(isStory)
    .filter(match)
    .slice()
    .sort(
      (a, b) =>
        (orderOf.get(a.chapterId) ?? 999) - (orderOf.get(b.chapterId) ?? 999) ||
        String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    );
});

// 按章节分组
const storyGroups = computed(() => {
  const groups = [];
  const map = new Map();
  for (const ev of storyEvents.value) {
    const key = ev.chapterId || '_none';
    if (!map.has(key)) {
      const idx = store.chapters.findIndex((c) => c.id === ev.chapterId);
      const g = { key, chapter: idx >= 0 ? store.chapters[idx] : null, events: [] };
      map.set(key, g);
      groups.push(g);
    }
    map.get(key).events.push(ev);
  }
  return groups;
});

// 史实背景：史实 + 手动（不随正文变化）
const bgEvents = computed(() => all.value.filter((t) => !isStory(t)).filter(match));
const chTitle = (id) => (store.chapters.find((c) => c.id === id) || {}).title || '';

async function syncAll() {
  if (syncing.value) return;
  syncing.value = true;
  syncNote.value = '';
  try {
    const res = await api.post(`/projects/${store.currentId}/timeline/sync`, {});
    await store.reload('timeline');
    const parts = [`已同步 ${res.chaptersSynced} 章，新增 ${res.created} 条事件`];
    if (res.chaptersSkipped) parts.push(`跳过未变化 ${res.chaptersSkipped} 章`);
    if (res.errors && res.errors.length) parts.push(`失败 ${res.errors.length} 章`);
    syncNote.value = parts.join('，') + (res.usage ? `（消耗 ${res.usage.total_tokens || 0} tokens）` : '');
    store.toast(parts.join('，'));
    if (res.errors && res.errors.length) store.toast('部分章节失败：' + res.errors[0], 'err');
  } catch (e) {
    store.toast('同步时间线失败：' + (e.message || '未知错误'), 'err');
  } finally {
    syncing.value = false;
  }
}

function goChapter(id) {
  if (!id) return;
  store.activeChapterId = id;
  store.ctx.chapterId = id;
  router.push('/writing');
}
</script>

<template>
  <section class="view">
    <div class="toolbar panel">
      <div class="search-box">
        <span class="s-ico">⌕</span>
        <input v-model="q" placeholder="搜索事件 / 地点 / 人物…" autocomplete="off" />
      </div>
      <div class="seg">
        <button v-for="o in FILTERS" :key="o" :class="{ active: f === o }" @click="f = o">{{ o }}</button>
      </div>
      <div class="spacer"></div>
      <span class="hint">故事线 {{ storyCount }} · 史实背景 {{ bgCount }} · 共 {{ all.length }} 条</span>
      <button
        class="btn btn-ai"
        :disabled="syncing || !store.chapters.length"
        title="用 DeepSeek 从每章正文（无正文时用章节摘要）提取故事事件，写入时间线并关联章节"
        @click="syncAll"
      >
        {{ syncing ? '同步中…' : '✦ 从正文同步时间线' }}
      </button>
      <button class="btn btn-neon" @click="store.openModal('timeline')">＋ 新建事件</button>
    </div>

    <p v-if="syncNote" class="hint" style="margin: 10px 4px 0; color: var(--green)">{{ syncNote }}</p>
    <p class="hint" style="margin: 10px 4px 0">
      时间线跟着正文走：写完正文（或改完摘要）后点「✦ 从正文同步时间线」，AI 会从正文提取时间、地点、人物、事件并关联到章节——有正文用正文（标「正文提取」），没正文先用摘要占位（标「据摘要」），正文写好后重新同步会自动升级。故事线也会随上下文包一起交给 AI（模块：故事时间线）。
    </p>

    <!-- 故事线 -->
    <template v-if="f !== '史实背景'">
      <div class="tl-section-head">
        <h2 class="sec-title" style="margin: 0">故事线 · 跟着正文走</h2>
        <span class="badge badge-violet">{{ storyCount }} 条 · {{ storyGroups.length }} 章</span>
      </div>

      <template v-if="storyGroups.length">
        <div v-for="g in storyGroups" :key="g.key" class="tl-group">
          <div class="tl-ch-head">
            <span class="tl-ch-dot"></span>
            <template v-if="g.chapter">
              <a class="tl-ch-title" href="#" title="去写作台打开这一章" @click.prevent="goChapter(g.chapter.id)">{{ g.chapter.title }}</a>
              <span
                class="badge"
                :class="g.chapter.status === '定稿' ? 'badge-green' : g.chapter.status === '修订' ? 'badge-gold' : 'badge-dim'"
              >{{ g.chapter.status }}</span>
            </template>
            <span v-else class="tl-ch-title">未关联章节</span>
            <span class="hint">{{ g.events.length }} 个事件</span>
          </div>
          <div class="timeline" style="margin-top: 8px">
            <div v-for="t in g.events" :key="t.id" class="tl-item">
              <div class="tl-card panel">
                <div class="tl-meta" style="margin-bottom: 2px">
                  <span class="tl-date">◷ {{ t.date || '时间待定' }}</span>
                  <span class="badge" :class="SOURCE_BADGE[t.source] || 'badge-dim'">{{ SOURCE_LABEL[t.source] || t.source }}</span>
                  <span v-if="g.chapter" class="badge badge-cyan" style="cursor: pointer" @click="goChapter(g.chapter.id)">关联：{{ g.chapter.title }}</span>
                </div>
                <h3 class="tl-title">{{ t.title }}</h3>
                <div v-if="t.place || splitTags(t.characters).length" class="tl-meta">
                  <span v-if="t.place">地点：{{ t.place }}</span>
                  <span v-for="c in splitTags(t.characters)" :key="c" class="chip">{{ c }}</span>
                </div>
                <p v-if="t.content" class="card-desc">{{ t.content }}</p>
                <div class="card-actions">
                  <button class="btn btn-sm" @click="store.openModal('timeline', t)">编辑</button>
                  <button class="btn btn-sm btn-danger" @click="store.removeEntity('timeline', t.id)">删除</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>

      <div v-else class="empty">
        <div class="em-ico">◷</div>
        <h3>故事线还没有事件</h3>
        <p>写完正文（或确认章节摘要）后，点下方按钮让 AI 从正文提取时间线事件，跟着章节走。</p>
        <button class="btn btn-ai" :disabled="syncing" @click="syncAll">{{ syncing ? '同步中…' : '✦ 从正文同步时间线' }}</button>
      </div>
    </template>

    <!-- 史实背景 -->
    <template v-if="f !== '故事线'">
      <div class="tl-section-head" style="margin-top: 24px">
        <h2 class="sec-title" style="margin: 0">史实背景</h2>
        <span class="badge badge-gold">{{ bgCount }} 条</span>
        <span class="hint" style="margin-left: 6px">来自总纲史实年表与手动添加的事件（不随正文变化）</span>
      </div>

      <template v-if="bgEvents.length">
        <div class="timeline">
          <div v-for="t in bgEvents" :key="t.id" class="tl-item">
            <div class="tl-card panel">
              <div class="tl-meta" style="margin-bottom: 2px">
                <span class="tl-date">◷ {{ t.date || '时间待定' }}</span>
                <span class="badge" :class="SOURCE_BADGE[t.source] || 'badge-dim'">{{ SOURCE_LABEL[t.source] || t.source || '手动' }}</span>
              </div>
              <h3 class="tl-title">{{ t.title }}</h3>
              <div class="tl-meta">
                <span v-if="t.place">地点：{{ t.place }}</span>
                <span v-for="c in splitTags(t.characters)" :key="c" class="chip">{{ c }}</span>
                <span v-if="chTitle(t.chapterId)" class="badge badge-cyan" style="cursor: pointer" @click="goChapter(t.chapterId)">{{ chTitle(t.chapterId) }}</span>
              </div>
              <p v-if="t.content" class="card-desc">{{ t.content }}</p>
              <div class="card-actions">
                <button class="btn btn-sm" @click="store.openModal('timeline', t)">编辑</button>
                <button class="btn btn-sm btn-danger" @click="store.removeEntity('timeline', t.id)">删除</button>
              </div>
            </div>
          </div>
        </div>
      </template>

      <div v-else class="empty">
        <div class="em-ico">✦</div>
        <h3>{{ bgCount ? '没有匹配的事件' : '史实背景是空的' }}</h3>
        <p>把史实年表与故事节点记在这里，写的时候不会乱。</p>
        <button class="btn btn-neon" @click="store.openModal('timeline')">＋ 新建事件</button>
      </div>
    </template>
  </section>
</template>
