<script setup>
import { ref, computed } from 'vue';
import { useAppStore } from '../store.js';

const store = useAppStore();
const q = ref('');
const f = ref('全部');
const FILTERS = ['全部', '未回收', '已回收', '弃用'];
const FS_BADGE = { 未回收: 'badge-gold', 已回收: 'badge-green', 弃用: 'badge-dim' };

const list = computed(() => {
  const kw = q.value.trim().toLowerCase();
  return store.foreshadow.filter((x) => {
    if (f.value !== '全部' && x.status !== f.value) return false;
    if (!kw) return true;
    return ['title', 'content', 'notes'].some((k) => String(x[k] || '').toLowerCase().includes(kw));
  });
});
const chTitle = (id) => (store.chapters.find((c) => c.id === id) || {}).title || '';
</script>

<template>
  <section class="view">
    <div class="toolbar panel">
      <div class="search-box">
        <span class="s-ico">⌕</span>
        <input v-model="q" placeholder="搜索伏笔…" autocomplete="off" />
      </div>
      <div class="seg">
        <button v-for="o in FILTERS" :key="o" :class="{ active: f === o }" @click="f = o">{{ o }}</button>
      </div>
      <div class="spacer"></div>
      <span class="hint">未回收 {{ store.openForeshadow }} / 共 {{ store.foreshadow.length }} 条</span>
      <button class="btn btn-neon" @click="store.openModal('foreshadow')">＋ 新建伏笔</button>
    </div>

    <div v-if="list.length" class="card-grid">
      <div v-for="x in list" :key="x.id" class="entity-card">
        <div class="card-top">
          <span class="badge" :class="FS_BADGE[x.status] || 'badge-gold'">{{ x.status || '未回收' }}</span>
        </div>
        <h3 class="card-title">{{ x.title || '未命名伏笔' }}</h3>
        <p class="card-desc">{{ x.content }}</p>
        <div class="fs-path">
          <span>埋设：<b>{{ chTitle(x.plantedChapter) || x.plantedLabel || '未关联' }}</b></span>
          <span>→</span>
          <span>回收：<b>{{ chTitle(x.payoffChapter) || x.payoffLabel || '待定' }}</b></span>
        </div>
        <div v-if="x.notes" class="card-src">备注：{{ x.notes }}</div>
        <div class="card-actions">
          <button class="btn btn-sm" @click="store.openModal('foreshadow', x)">编辑</button>
          <button class="btn btn-sm btn-danger" @click="store.removeEntity('foreshadow', x.id)">删除</button>
        </div>
      </div>
    </div>

    <div v-else class="empty">
      <div class="em-ico">✦</div>
      <h3>{{ store.foreshadow.length ? '没有匹配的伏笔' : '还没有记录伏笔' }}</h3>
      <p>伏笔不记下来，写到后面就容易吃书。</p>
      <button class="btn btn-neon" @click="store.openModal('foreshadow')">＋ 新建伏笔</button>
    </div>
  </section>
</template>
