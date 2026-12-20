<script setup>
import { computed, onMounted, onBeforeUnmount } from 'vue';
import { useRoute } from 'vue-router';
import { useAppStore } from './store.js';
import AppSidebar from './components/AppSidebar.vue';
import AppTopbar from './components/AppTopbar.vue';
import EntityModal from './components/EntityModal.vue';
import ToastHost from './components/ToastHost.vue';

const store = useAppStore();
const route = useRoute();

const noScroll = computed(() => !!route.meta.noScroll);
const showSidebar = computed(() => !store.focus && !!store.project);

function onKey(e) {
  if (e.key === 'Escape' && store.modal.open) store.closeModal();
}

onMounted(() => {
  window.addEventListener('keydown', onKey);
  store.boot();
});
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <div class="app-shell">
    <AppSidebar v-show="showSidebar" />

    <div class="workspace">
      <AppTopbar v-show="!!store.currentId" />

      <main id="main" :class="{ 'no-scroll': noScroll }">
        <!-- 启动加载 -->
        <div v-if="store.booting && !store.booted && !store.bootError" class="center-screen">
          <div class="loader"></div>
          <p class="center-title">正在连接墨海书库…</p>
          <p class="hint">从 MongoDB 读取你的作品</p>
        </div>

        <!-- 启动失败 -->
        <div v-else-if="store.bootError" class="center-screen">
          <div class="em-ico">⚠</div>
          <h3>无法连接后端服务</h3>
          <p class="hint" style="margin: 8px 0 18px">{{ store.bootError }}</p>
          <button class="btn btn-neon" @click="store.boot()">重试</button>
        </div>

        <!-- 没有任何作品 -->
        <div v-else-if="!store.currentId" class="center-screen">
          <div class="em-ico">✦</div>
          <h3>还没有作品</h3>
          <p class="hint" style="margin: 8px 0 18px">新建一部作品开始写作；之前的 JSON 备份可以在导入后继续使用。</p>
          <button class="btn btn-neon btn-lg" @click="store.openModal('project')">＋ 新建作品</button>
        </div>

        <!-- 业务视图 -->
        <router-view v-else v-slot="{ Component }">
          <component :is="Component" :key="store.currentId" />
        </router-view>
      </main>
    </div>

    <EntityModal />
    <ToastHost />
  </div>
</template>
