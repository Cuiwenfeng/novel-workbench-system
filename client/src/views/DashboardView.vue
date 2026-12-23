<script setup>
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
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

const dotClass = (s) => ({ 大纲: 'st-outline', 草稿: 'st-draft', 修订: 'st-revise', 定稿: 'st-done' }[s] || 'st-draft');
const statusBadge = (s) => ({ 大纲: 'badge-violet', 草稿: 'badge-dim', 修订: 'badge-gold', 定稿: 'badge-green' }[s] || 'badge-dim');

function openChapter(id) {
  store.activeChapterId = id;
  store.ctx.chapterId = id;
  router.push('/writing');
}

/* ---------------- 全书健康体检（零 Token 实时扫描） ---------------- */
const audit = ref(null);
const auditBusy = ref(false);

async function loadAudit() {
  if (!store.currentId || auditBusy.value) return;
  auditBusy.value = true;
  try {
    audit.value = await api.get(`/projects/${store.currentId}/audit`);
  } catch (e) {
    audit.value = null;
  } finally {
    auditBusy.value = false;
  }
}

watch(() => store.currentId, loadAudit, { immediate: true });

const scoreClass = computed(() => {
  const s = audit.value && audit.value.summary ? audit.value.summary.healthScore : 0;
  if (s >= 85) return 'good';
  if (s >= 68) return 'warn';
  return 'bad';
});
const issueChapters = computed(() => (audit.value ? audit.value.chapters.filter((c) => c.lintHigh > 0 || c.lintMed > 0 || (c.wordCount > 0 && !c.hasSnapshot)) : []));
const alertForeshadows = computed(() => (audit.value ? audit.value.foreshadowAlerts.filter((f) => f.level === 'overdue' || f.level === 'due' || f.level === 'no_payoff') : []));
const miaChars = computed(() => (audit.value ? audit.value.characterAlerts.filter((c) => c.mia) : []));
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

    <!-- 全书健康体检仪表盘（零 Token 实时扫描） -->
    <div class="panel audit-panel">
      <div class="audit-head">
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
          <h2 class="sec-title" style="margin: 0">🩺 全书健康体检</h2>
          <span v-if="audit && audit.summary" class="audit-score" :class="scoreClass">
            {{ audit.summary.healthScore }} 分
          </span>
          <span class="hint">实时扫描全书字数达标、AI 套话/现代词、跨章算术冲突、伏笔超时与人物失踪（0 token）</span>
        </div>
        <button class="btn btn-sm" :disabled="auditBusy" @click="loadAudit">{{ auditBusy ? '扫描中…' : '↻ 重新体检' }}</button>
      </div>

      <template v-if="audit && audit.summary">
        <div v-if="audit.arithmeticWarnings && audit.arithmeticWarnings.some((w) => w.includes('多种月息数值'))" class="audit-warn-banner">
          <div v-for="(w, wi) in audit.arithmeticWarnings" :key="wi">{{ w }}</div>
        </div>

        <div class="audit-kpis">
          <div class="audit-kpi"><b>{{ audit.summary.writtenChapters }} / {{ audit.summary.totalChapters }}</b><small>已动笔章节（均 {{ fmtNum(audit.summary.avgWords) }} 字）</small></div>
          <div class="audit-kpi"><b>{{ audit.summary.snapshotPct }}%</b><small>事实快照覆盖率（{{ audit.summary.snapshotCount }} 章）</small></div>
          <div class="audit-kpi"><b>{{ audit.summary.totalLintHigh }} / {{ audit.summary.totalLintMed }}</b><small>硬伤 / 中度套话命中</small></div>
          <div class="audit-kpi"><b>{{ audit.summary.overdueForeshadowCount }} / {{ audit.summary.dueForeshadowCount }}</b><small>超时 / 临期回收伏笔</small></div>
          <div class="audit-kpi"><b>{{ audit.summary.miaCharacterCount }}</b><small>在场但久未出场人物</small></div>
        </div>

        <div class="audit-alerts">
          <div class="audit-box">
            <h3>需要关注的已写章节</h3>
            <template v-if="issueChapters.length">
              <div v-for="c in issueChapters.slice(0, 6)" :key="c.id" class="audit-row" @click="openChapter(c.id)">
                <b style="flex-shrink: 0">{{ c.title }}</b>
                <span v-if="c.lintHigh" class="badge badge-pink">硬伤 {{ c.lintHigh }}</span>
                <span v-if="c.lintMed" class="badge badge-gold">提示 {{ c.lintMed }}</span>
                <span v-if="!c.hasSnapshot" class="badge badge-dim">缺快照</span>
                <span class="hint" style="margin-left: auto">{{ fmtNum(c.wordCount) }} 字</span>
              </div>
            </template>
            <div v-else class="hint">全部已写章节体检通过，状态健康。</div>
          </div>

          <div class="audit-box">
            <h3>伏笔回收雷达 & 人物失踪提醒</h3>
            <template v-if="alertForeshadows.length || miaChars.length">
              <div v-for="f in alertForeshadows.slice(0, 4)" :key="'f_' + f.id" class="audit-row" @click="router.push('/foreshadow')">
                <span class="badge" :class="f.level === 'overdue' ? 'badge-pink' : f.level === 'due' ? 'badge-gold' : 'badge-dim'">
                  {{ f.level === 'overdue' ? '超时' : f.level === 'due' ? '临期' : '待定' }}
                </span>
                <b>{{ f.title }}</b>
                <span class="hint" style="margin-left: auto">{{ f.hint }}</span>
              </div>
              <div v-for="chItem in miaChars.slice(0, 3)" :key="'c_' + chItem.id" class="audit-row" @click="router.push('/characters')">
                <span class="badge badge-violet">失踪</span>
                <b>{{ chItem.name }}</b>
                <span class="hint" style="margin-left: auto">已隔 {{ chItem.gapSinceLast }} 章未出场</span>
              </div>
            </template>
            <div v-else class="hint">暂无超时伏笔或久未出场的在场人物。</div>
          </div>
        </div>
      </template>
      <div v-else-if="!auditBusy" class="hint">点击「↻ 重新体检」生成全书扫描报告。</div>
    </div>
  </section>
</template>
