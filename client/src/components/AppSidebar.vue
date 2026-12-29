<script setup>
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '../store.js';

const store = useAppStore();
const route = useRoute();
const router = useRouter();

const NAV = [
  { v: 'dashboard', label: '总览', icon: '◉', to: '/' },
  { v: 'writing', label: '写作台', icon: '✎', to: '/writing' },
  { v: 'outline', label: '大纲', icon: '▦', to: '/outline' },
  { v: 'style', label: '写作风格', icon: '◈', to: '/style' },
  { v: 'characters', label: '人物库', icon: '☰', to: '/characters' },
  { v: 'settings', label: '世界观', icon: '❖', to: '/world' },
  { v: 'timeline', label: '时间线', icon: '◷', to: '/timeline' },
  { v: 'foreshadow', label: '伏笔台', icon: '⚑', to: '/foreshadow' },
  { v: 'library', label: '资料库', icon: '▤', to: '/library' },
  { v: 'memory', label: '记忆库', icon: '✦', to: '/memory' },
  { v: 'context', label: '上下文包', icon: '⚡', to: '/context' },
  { v: 'vault', label: '数据与设置', icon: '⚙', to: '/vault' },
];

const counts = computed(() => {
  const c = {};
  if (store.chapters.length) c.writing = { text: String(store.chapters.length) };
  if (store.characters.length) c.characters = { text: String(store.characters.length) };
  if (store.openForeshadow) c.foreshadow = { text: '未回收 ' + store.openForeshadow, hot: true };
  if (store.library.length) c.library = { text: String(store.library.length) };
  if (store.memory.length) c.memory = { text: String(store.memory.length) };
  return c;
});

async function onSwitch(e) {
  const id = e.target.value;
  if (!id || id === store.currentId) return;
  try {
    await store.selectProject(id);
    store.focus = false;
    router.push('/');
  } catch (err) {
    store.toast('切换作品失败：' + err.message, 'err');
  }
}
</script>

<template>
  <aside id="sidebar">
    <div class="logo">
      <div class="logo-mark">墨</div>
      <div>
        <div class="logo-name">墨海</div>
        <div class="logo-sub">NOVEL WORKBENCH</div>
      </div>
    </div>

    <div class="project-switch">
      <div class="ps-label">CURRENT PROJECT</div>
      <div class="ps-row">
        <select class="ps-select" :value="store.currentId || ''" title="切换作品" @change="onSwitch">
          <option v-for="p in store.projects" :key="p.id" :value="p.id">{{ p.title }}</option>
        </select>
        <button class="icon-btn" title="新建作品" @click="store.openModal('project')">＋</button>
      </div>
    </div>

    <nav class="nav">
      <router-link v-for="n in NAV" :key="n.v" :to="n.to" class="nav-item" :class="{ active: route.name === n.v }">
        <span class="ni-icon">{{ n.icon }}</span>
        <span class="ni-label">{{ n.label }}</span>
        <span v-if="counts[n.v]" class="ni-count" :class="{ hot: counts[n.v].hot }">{{ counts[n.v].text }}</span>
      </router-link>
    </nav>

    <div class="side-foot">
      <div class="sf-line"><span class="sf-dot"></span>MongoDB 已连接</div>
      <div class="sf-tip">Vue 3 + Vite + Express + MongoDB<br />写作自动存库 · 记得在「数据与设置」导出备份</div>
    </div>
  </aside>
</template>
