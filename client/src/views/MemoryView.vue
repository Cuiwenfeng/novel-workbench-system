<script setup>
import { ref, computed } from 'vue';
import { useAppStore } from '../store.js';
import { splitTags } from '../utils.js';

const store = useAppStore();
const q = ref('');
const f = ref('全部');
const TYPES = ['全部', '章节摘要', '世界状态', '角色状态', '剧情决策', '写作约定'];
const MEM_BADGE = {
  章节摘要: 'badge-cyan',
  世界状态: 'badge-violet',
  角色状态: 'badge-green',
  剧情决策: 'badge-gold',
  写作约定: 'badge-pink',
};

const list = computed(() => {
  const kw = q.value.trim().toLowerCase();
  return store.memory.filter((x) => {
    if (f.value !== '全部' && x.type !== f.value) return false;
    if (!kw) return true;
    return ['title', 'content', 'tags', 'type'].some((k) => String(x[k] || '').toLowerCase().includes(kw));
  });
});
</script>

<template>
  <section class="view">
    <div class="toolbar panel">
      <div class="search-box">
        <span class="s-ico">⌕</span>
        <input v-model="q" placeholder="搜索记忆…" autocomplete="off" />
      </div>
      <div class="seg">
        <button v-for="o in TYPES" :key="o" :class="{ active: f === o }" @click="f = o">{{ o }}</button>
      </div>
      <div class="spacer"></div>
      <button class="btn btn-neon" @click="store.openModal('memory')">＋ 写入记忆</button>
    </div>

    <div class="panel" style="margin-top: 14px; padding: 14px 18px; border-style: dashed">
      <div class="hint">
        <b style="color: #cfe0f8">长期记忆怎么用：</b>每写完一章，在写作台填「本章摘要」；把关键的世界状态、人物状态、剧情决策记在这里。写下一章前，打开「⚡ 上下文包」勾选记忆模块，一键复制给 AI 搭档——它就知道前面发生过什么、什么不能写崩。也可以在「数据与设置」里导出「记忆同步文件」，保存为 <code>novel-workbench/MEMORY.md</code>，让 WorkBuddy 跨会话也能读到。
      </div>
    </div>

    <div v-if="list.length" class="mem-list">
      <div v-for="x in list" :key="x.id" class="mem-item">
        <div class="mem-head">
          <span class="badge" :class="MEM_BADGE[x.type] || 'badge-dim'">{{ x.type || '记忆' }}</span>
          <span class="mem-date">{{ x.date }}</span>
          <span v-for="t in splitTags(x.tags)" :key="t" class="badge badge-dim">{{ t }}</span>
        </div>
        <h3 class="mem-title">{{ x.title }}</h3>
        <div class="mem-content">{{ x.content }}</div>
        <div class="card-actions">
          <button class="btn btn-sm" @click="store.openModal('memory', x)">编辑</button>
          <button class="btn btn-sm btn-danger" @click="store.removeEntity('memory', x.id)">删除</button>
        </div>
      </div>
    </div>

    <div v-else class="empty">
      <div class="em-ico">✦</div>
      <h3>{{ store.memory.length ? '没有匹配的记忆' : '记忆库还是空的' }}</h3>
      <p>写下第一条长期记忆：世界状态、写作约定、或者第一章的剧情摘要。</p>
      <button class="btn btn-neon" @click="store.openModal('memory')">＋ 写入记忆</button>
    </div>
  </section>
</template>
