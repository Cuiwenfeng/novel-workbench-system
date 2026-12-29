import { createRouter, createWebHistory } from 'vue-router';

const routes = [
  { path: '/', name: 'dashboard', component: () => import('./views/DashboardView.vue'), meta: { label: '总览', en: 'DASHBOARD' } },
  { path: '/writing', name: 'writing', component: () => import('./views/WritingView.vue'), meta: { label: '写作台', en: 'WRITING', noScroll: true } },
  { path: '/outline', name: 'outline', component: () => import('./views/OutlineView.vue'), meta: { label: '大纲', en: 'OUTLINE' } },
  { path: '/style', name: 'style', component: () => import('./views/StyleView.vue'), meta: { label: '写作风格', en: 'STYLE' } },
  { path: '/characters', name: 'characters', component: () => import('./views/CharactersView.vue'), meta: { label: '人物库', en: 'CHARACTERS' } },
  { path: '/world', name: 'settings', component: () => import('./views/WorldView.vue'), meta: { label: '世界观', en: 'WORLD' } },
  { path: '/timeline', name: 'timeline', component: () => import('./views/TimelineView.vue'), meta: { label: '时间线', en: 'TIMELINE' } },
  { path: '/foreshadow', name: 'foreshadow', component: () => import('./views/ForeshadowView.vue'), meta: { label: '伏笔台', en: 'FORESHADOW' } },
  { path: '/library', name: 'library', component: () => import('./views/LibraryView.vue'), meta: { label: '资料库', en: 'LIBRARY' } },
  { path: '/memory', name: 'memory', component: () => import('./views/MemoryView.vue'), meta: { label: '记忆库', en: 'MEMORY' } },
  { path: '/context', name: 'context', component: () => import('./views/ContextView.vue'), meta: { label: '上下文包', en: 'CONTEXT PACK' } },
  { path: '/vault', name: 'vault', component: () => import('./views/VaultView.vue'), meta: { label: '数据与设置', en: 'VAULT' } },
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
});

router.afterEach((to) => {
  const label = to.meta && to.meta.label ? to.meta.label : '';
  document.title = (label ? label + ' · ' : '') + '墨海 · 小说写作工作台';
});

export default router;
