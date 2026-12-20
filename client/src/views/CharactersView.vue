<script setup>
import { ref, computed } from 'vue';
import { useAppStore } from '../store.js';
import { splitTags, splitLines, truncate } from '../utils.js';

const store = useAppStore();
const q = ref('');
const f = ref('全部');
const FILTERS = ['全部', '在场', '离场', '死亡'];
const STATUS_BADGE = { 在场: 'badge-green', 离场: 'badge-gold', 死亡: 'badge-red' };

const list = computed(() => {
  const kw = q.value.trim().toLowerCase();
  return store.characters.filter((c) => {
    if (f.value !== '全部' && c.status !== f.value) return false;
    if (!kw) return true;
    return ['name', 'alias', 'role', 'camp', 'personality', 'relations', 'tags', 'notes', 'appearance'].some((k) =>
      String(c[k] || '').toLowerCase().includes(kw)
    );
  });
});
const presentCount = computed(() => store.characters.filter((c) => c.status === '在场').length);
const rels = (c) => splitLines(c.relations).slice(0, 4);
</script>

<template>
  <section class="view">
    <div class="toolbar panel">
      <div class="search-box">
        <span class="s-ico">⌕</span>
        <input v-model="q" placeholder="搜索人物 / 身份 / 标签…" autocomplete="off" />
      </div>
      <div class="seg">
        <button v-for="o in FILTERS" :key="o" :class="{ active: f === o }" @click="f = o">{{ o }}</button>
      </div>
      <div class="spacer"></div>
      <span class="hint">在场 {{ presentCount }} / 共 {{ store.characters.length }} 位</span>
      <button class="btn btn-neon" @click="store.openModal('character')">＋ 新建人物</button>
    </div>

    <div v-if="list.length" class="card-grid">
      <div v-for="c in list" :key="c.id" class="entity-card">
        <div class="card-top">
          <span class="badge" :class="STATUS_BADGE[c.status] || 'badge-green'">● {{ c.status || '在场' }}</span>
          <span v-for="t in splitTags(c.tags)" :key="t" class="badge badge-dim">{{ t }}</span>
        </div>
        <h3 class="card-title">{{ c.name || '未命名' }}<small v-if="c.alias">{{ c.alias }}</small></h3>
        <div class="card-sub">
          {{ c.role || '身份待定' }}{{ c.camp ? ' · ' + c.camp : '' }}{{ c.age ? ' · ' + c.age + ' 岁' : '' }}
        </div>
        <p v-if="c.personality" class="card-desc">{{ truncate(c.personality, 70) }}</p>
        <p v-if="c.appearance" class="card-desc dim">{{ truncate(c.appearance, 52) }}</p>
        <div v-if="rels(c).length" class="chip-row">
          <span v-for="r in rels(c)" :key="r" class="chip">{{ r }}</span>
        </div>
        <div v-if="c.notes" class="card-src">备注：{{ truncate(c.notes, 44) }}</div>
        <div class="card-actions">
          <button class="btn btn-sm" @click="store.openModal('character', c)">编辑</button>
          <button class="btn btn-sm btn-danger" @click="store.removeEntity('characters', c.id)">删除</button>
        </div>
      </div>
    </div>

    <div v-else class="empty">
      <div class="em-ico">✦</div>
      <h3>没有匹配的人物</h3>
      <p>换个关键词，或者新建一张人物卡。</p>
      <button class="btn btn-neon" @click="store.openModal('character')">＋ 新建人物</button>
    </div>
  </section>
</template>
