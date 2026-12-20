<script setup>
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { countWords, fmtNum, truncate } from '../utils.js';

const store = useAppStore();
const router = useRouter();

const MEM_BADGE = {
  章节摘要: 'badge-cyan',
  世界状态: 'badge-violet',
  角色状态: 'badge-green',
  剧情决策: 'badge-gold',
  写作约定: 'badge-pink',
};

const m = computed(() => store.project || {});
const total = computed(() => store.totalWords);
const today = computed(() => store.todayWords);
const dailyPct = computed(() => (m.value.dailyGoal ? Math.min(100, Math.round((today.value / m.value.dailyGoal) * 100)) : 0));
const totalPct = computed(() => (m.value.targetWords ? Math.min(100, (total.value / m.value.targetWords) * 100) : 0));
const doneChapters = computed(() => store.chapters.filter((c) => c.status === '定稿').length);
const openFs = computed(() => store.foreshadow.filter((x) => x.status === '未回收'));
const recentMemory = computed(() =>
  store.memory
    .slice()
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, 3)
);

const dotClass = (s) => ({ 草稿: 'st-draft', 修订: 'st-revise', 定稿: 'st-done' }[s] || 'st-draft');
const statusBadge = (s) => ({ 草稿: 'badge-dim', 修订: 'badge-gold', 定稿: 'badge-green' }[s] || 'badge-dim');

function openChapter(id) {
  store.activeChapterId = id;
  store.ctx.chapterId = id;
  router.push('/writing');
}
</script>

<template>
  <section class="view">
    <!-- 作品头图 -->
    <div class="hero panel">
      <div class="hero-left">
        <div class="eyebrow">NOVEL WORKBENCH · 资料库调用 + 长期记忆</div>
        <h1>《{{ m.title }}》</h1>
        <div class="hero-sub">{{ m.volume || '未设置卷名' }}{{ m.era ? ' · ' + m.era : '' }}</div>
        <div v-if="m.logline" class="hero-logline">{{ m.logline }}</div>
        <div class="hero-tags">
          <span class="badge badge-cyan">{{ store.chapters.length }} 章</span>
          <span class="badge badge-violet">{{ store.characters.length }} 位人物</span>
          <span class="badge badge-pink">{{ openFs.length }} 条伏笔待回收</span>
          <span class="badge badge-green">{{ store.memory.length }} 条长期记忆</span>
        </div>
      </div>
      <div class="hero-today">
        <div class="ht-label">今日码字 TODAY</div>
        <div class="ht-num">{{ fmtNum(today) }}<span>字</span></div>
        <div class="ht-goal">每日目标 {{ fmtNum(m.dailyGoal) }} 字</div>
        <div class="bar"><i :style="{ width: dailyPct + '%' }"></i></div>
        <div class="ht-sub">
          {{ dailyPct >= 100 ? '今日目标已达成 ⚡' : '还差 ' + fmtNum(Math.max(0, (m.dailyGoal || 0) - today)) + ' 字' }}
        </div>
      </div>
    </div>

    <!-- 统计卡 -->
    <div class="stat-grid">
      <div class="stat">
        <div class="num">{{ fmtNum(total) }}</div>
        <div class="lbl">总字数</div>
        <div class="sub">本卷进度 {{ totalPct.toFixed(1) }}%</div>
      </div>
      <div class="stat green">
        <div class="num">{{ store.chapters.length }} <small>章</small></div>
        <div class="lbl">章节</div>
        <div class="sub">定稿 {{ doneChapters }} 章</div>
      </div>
      <div class="stat violet">
        <div class="num">{{ store.characters.length }}</div>
        <div class="lbl">人物卡</div>
        <div class="sub">在场 {{ store.presentCharacters }} 位</div>
      </div>
      <div class="stat gold">
        <div class="num">{{ openFs.length }}</div>
        <div class="lbl">待回收伏笔</div>
        <div class="sub">共 {{ store.foreshadow.length }} 条</div>
      </div>
      <div class="stat pink">
        <div class="num">{{ store.memory.length }}</div>
        <div class="lbl">长期记忆</div>
        <div class="sub">条</div>
      </div>
      <div class="stat">
        <div class="num">{{ store.library.length }}</div>
        <div class="lbl">资料库条目</div>
        <div class="sub">设定 {{ store.settings.length }} 条</div>
      </div>
    </div>

    <!-- 卷进度 + 伏笔 + 记忆 -->
    <div class="two-col">
      <div class="panel">
        <h2 class="sec-title">卷进度与章节</h2>
        <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 12px">
          <div class="bar" style="flex: 1"><i :style="{ width: totalPct + '%' }"></i></div>
          <span style="font-family: var(--font-mono); font-size: 12px; color: var(--muted); white-space: nowrap">
            {{ fmtNum(total) }} / {{ fmtNum(m.targetWords) }} 字
          </span>
        </div>
        <div v-if="store.chapters.length" class="dash-list">
          <div v-for="c in store.chapters" :key="c.id" class="dash-ch" @click="openChapter(c.id)">
            <span class="st-dot" :class="dotClass(c.status)"></span>
            <span class="dch-title">{{ c.title }}</span>
            <span class="dch-wc">{{ fmtNum(countWords(c.content)) }} 字</span>
            <span class="badge" :class="statusBadge(c.status)">{{ c.status }}</span>
          </div>
        </div>
        <div v-else class="hint" style="padding: 10px 4px">还没有章节，去写作台新建第一章吧。</div>
      </div>

      <div>
        <div class="panel">
          <h2 class="sec-title" style="margin-bottom: 4px">未回收伏笔</h2>
          <template v-if="openFs.length">
            <div v-for="f in openFs.slice(0, 5)" :key="f.id" class="mini-item" @click="router.push('/foreshadow')">
              <span class="badge badge-gold" style="margin-top: 2px">伏</span>
              <div>
                <div class="mi-title">{{ f.title }}</div>
                <div class="mi-sub">{{ truncate(f.content, 42) }}</div>
              </div>
            </div>
          </template>
          <div v-else class="hint" style="padding: 6px 2px">没有未回收的伏笔，稳。</div>
        </div>

        <div class="panel" style="margin-top: 14px">
          <h2 class="sec-title" style="margin-bottom: 4px">最近记忆</h2>
          <template v-if="recentMemory.length">
            <div v-for="x in recentMemory" :key="x.id" class="mini-item" @click="router.push('/memory')">
              <span class="badge" :class="MEM_BADGE[x.type] || 'badge-dim'" style="margin-top: 2px">{{ x.type || '记忆' }}</span>
              <div>
                <div class="mi-title">{{ x.title }}</div>
                <div class="mi-sub">{{ truncate(x.content, 46) }}</div>
              </div>
            </div>
          </template>
          <div v-else class="hint" style="padding: 6px 2px">记忆库还是空的。</div>
        </div>
      </div>
    </div>
  </section>
</template>
