<script setup>
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '../store.js';

const store = useAppStore();
const route = useRoute();
const router = useRouter();

const current = computed(() => ({
  label: (route.meta && route.meta.label) || '总览',
  en: (route.meta && route.meta.en) || '',
}));

function goContext() {
  if (store.activeChapterId) store.ctx.chapterId = store.activeChapterId;
  router.push('/context');
}
</script>

<template>
  <header id="topbar">
    <div class="tb-crumb">
      <span class="tb-view">{{ current.label }}</span>
      <span class="tb-en">{{ current.en }}</span>
    </div>
    <div class="tb-right">
      <span id="save-status">{{ store.saveLabel }}</span>
      <button class="btn btn-neon" @click="goContext">⚡ 上下文包</button>
    </div>
  </header>
</template>
