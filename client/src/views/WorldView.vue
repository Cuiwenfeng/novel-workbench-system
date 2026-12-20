<script setup>
import { ref, computed } from 'vue';
import { useAppStore } from '../store.js';
import { splitTags } from '../utils.js';

const store = useAppStore();
const q = ref('');
const f = ref('全部');
const FILTERS = ['全部', '地理', '金融', '海商', '朝廷', '风俗', '器物', '其他'];

const list = computed(() => {
  const kw = q.value.trim().toLowerCase();
  return store.settings.filter((s) => {
    if (f.value !== '全部' && s.category !== f.value) return false;
    if (!kw) return true;
    return ['title', 'content', 'category', 'tags', 'source'].some((k) => String(s[k] || '').toLowerCase().includes(kw));
  });
});
</script>

<template>
  <section class="view">
    <div class="toolbar panel">
      <div class="search-box">
        <span class="s-ico">⌕</span>
        <input v-model="q" placeholder="搜索设定 / 标签…" autocomplete="off" />
      </div>
      <div class="seg">
        <button v-for="o in FILTERS" :key="o" :class="{ active: f === o }" @click="f = o">{{ o }}</button>
      </div>
      <div class="spacer"></div>
      <button class="btn btn-neon" @click="store.openModal('setting')">＋ 新建设定</button>
    </div>

    <div v-if="list.length" class="card-grid">
      <div v-for="s in list" :key="s.id" class="entity-card">
        <div class="card-top">
          <span class="badge badge-cyan">{{ s.category || '其他' }}</span>
          <span v-for="t in splitTags(s.tags)" :key="t" class="badge badge-dim">{{ t }}</span>
        </div>
        <h3 class="card-title">{{ s.title || '未命名' }}</h3>
        <p class="card-desc clamp">{{ s.content }}</p>
        <div v-if="s.source" class="card-src">来源：{{ s.source }}</div>
        <div class="card-actions">
          <button class="btn btn-sm" @click="store.openModal('setting', s)">编辑</button>
          <button class="btn btn-sm btn-danger" @click="store.removeEntity('settings', s.id)">删除</button>
        </div>
      </div>
    </div>

    <div v-else class="empty">
      <div class="em-ico">✦</div>
      <h3>没有匹配的设定</h3>
      <p>换个关键词，或者新建一条世界观设定。</p>
      <button class="btn btn-neon" @click="store.openModal('setting')">＋ 新建设定</button>
    </div>
  </section>
</template>
