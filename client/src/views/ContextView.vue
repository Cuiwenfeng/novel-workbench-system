<script setup>
import { ref, watch, onBeforeUnmount } from 'vue';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { copyText, fmtNum } from '../utils.js';

const store = useAppStore();

const result = ref({ text: '', wordCount: 0, tokens: 0 });
const loading = ref(false);
let timer = null;
let seq = 0;

const MODS = [
  ['meta', '作品信息', '书名、卷名、时代、当前章节'],
  ['memCore', '核心记忆', '世界状态 / 角色状态 / 写作约定 / 剧情决策'],
  ['memSummaries', '章节摘要记忆', '每章剧情摘要，保证剧情连贯'],
  ['chapters', '全书章节与前后衔接', '全书各章细纲、上一章结尾与下一章边界'],
  ['chars', '全人物库', '在场人物详卡 + 离场/死亡人物完整基准（防乱造）'],
  ['settings', '世界观设定', '地理 / 金融 / 海商 / 朝廷 / 考据出处…'],
  ['foreshadow', '伏笔台', '未回收伏笔（勿泄底）+ 已回收伏笔（防重复）'],
  ['timeline', '完整时间线', '史实背景年表 + 正文/摘要提取的故事线'],
  ['library', '大纲与资料库', '总纲全文、历史人物使用表与考据素材（默认开启）'],
  ['chapterSummary', '本章细纲与摘要', 'outline（写前细纲）+ summary（写后梗概）'],
  ['chapterBody', '当前章节正文', '接续写作时附上已写正文'],
];

async function fetchCtx() {
  if (!store.currentId) return;
  const mySeq = ++seq;
  loading.value = true;
  try {
    const mods = Object.keys(store.ctx.mods)
      .filter((k) => store.ctx.mods[k])
      .join(',');
    const qs = new URLSearchParams({ chapterId: store.ctx.chapterId || '', mods }).toString();
    const r = await api.get(`/projects/${store.currentId}/context?${qs}`);
    if (mySeq === seq) result.value = r;
  } catch (e) {
    if (mySeq === seq) store.toast('生成上下文包失败：' + e.message, 'err');
  } finally {
    if (mySeq === seq) loading.value = false;
  }
}

watch(
  () => [store.ctx.chapterId, JSON.stringify(store.ctx.mods), store.currentId],
  () => {
    clearTimeout(timer);
    timer = setTimeout(fetchCtx, 120);
  },
  { immediate: true }
);

onBeforeUnmount(() => clearTimeout(timer));

async function copy() {
  if (!result.value.text) return;
  const ok = await copyText(result.value.text);
  store.toast(ok ? '已复制到剪贴板，去粘贴给 AI 吧' : '复制失败，请手动选择文本复制', ok ? 'ok' : 'err');
}

function onChapterChange(e) {
  store.ctx.chapterId = e.target.value;
}
function toggleMod(key, checked) {
  store.ctx.mods[key] = checked;
}

/* ---------------- AI 试写本章（DeepSeek，用当前勾选的上下文包） ---------------- */
const aiBusy = ref(false);
const aiText = ref('');
const aiError = ref('');
const aiMeta = ref('');

async function aiDraft() {
  if (aiBusy.value || !store.ctx.chapterId) return;
  aiBusy.value = true;
  aiError.value = '';
  aiText.value = '';
  aiMeta.value = '';
  try {
    const mods = Object.keys(store.ctx.mods)
      .filter((k) => store.ctx.mods[k])
      .join(',');
    const res = await api.post(`/projects/${store.currentId}/ai/write`, {
      chapterId: store.ctx.chapterId,
      task: 'fromSummary',
      targetWords: 800,
      mods,
    });
    aiText.value = res.content || '';
    const u = res.usage || {};
    aiMeta.value = `模型 ${res.model || 'deepseek'} · 上下文 ${fmtNum(res.contextWords || 0)} 字 · 消耗 ${fmtNum((u.prompt_tokens || 0) + (u.completion_tokens || 0))} tokens`;
  } catch (e) {
    aiError.value = e.message || '生成失败';
  } finally {
    aiBusy.value = false;
  }
}

async function copyAiDraft() {
  if (!aiText.value) return;
  const ok = await copyText(aiText.value);
  store.toast(ok ? '已复制 AI 试写正文，去写作台粘贴吧' : '复制失败，请手动选择复制', ok ? 'ok' : 'err');
}
</script>

<template>
  <section class="view">
    <div v-if="!store.chapters.length" class="empty">
      <div class="em-ico">⚡</div>
      <h3>还没有章节</h3>
      <p>先去写作台新建一章、写上几句，再来生成上下文包。</p>
      <router-link class="btn btn-neon" to="/writing">去写作台</router-link>
    </div>

    <template v-else>
      <div class="ctx-layout">
        <!-- 配置 -->
        <div class="panel">
          <div class="ctx-step">1 · 选择当前章节</div>
          <select class="ctx-select" :value="store.ctx.chapterId || ''" @change="onChapterChange">
            <option v-for="c in store.chapters" :key="c.id" :value="c.id">{{ c.title }}（{{ c.status }}）</option>
          </select>

          <div class="ctx-step">2 · 勾选要注入的模块</div>
          <label v-for="[key, title, desc] in MODS" :key="key" class="toggle">
            <input type="checkbox" :checked="store.ctx.mods[key]" @change="toggleMod(key, $event.target.checked)" />
            <span class="tk"></span>
            <span class="tt">
              <b>{{ title }}</b>
              <small>{{ desc }}</small>
            </span>
          </label>

          <div
            class="hint"
            style="margin-top: 10px; padding: 10px 12px; background: rgba(5, 9, 18, 0.5); border-radius: 10px; border: 1px dashed var(--line)"
          >
            右侧预览由后端 <code>GET /api/projects/:id/context</code> 实时拼装（服务端直读 MongoDB）。复制后粘贴给 AI，就能带着全部设定、记忆和伏笔继续创作；也可以直接点「✦ 让 AI 试写本章」，用当前勾选的模块让 DeepSeek 写一段开篇。
          </div>
        </div>

        <!-- 预览 -->
        <div class="panel ctx-preview">
          <div class="ctx-head">
            <h2 class="sec-title">3 · 上下文包预览</h2>
            <span class="ctx-count">约 {{ fmtNum(result.wordCount) }} 字 · 估算 {{ fmtNum(result.tokens) }} tokens</span>
            <button class="btn btn-pink btn-lg" :disabled="aiBusy" title="用当前勾选的上下文包，让 DeepSeek 按本章摘要试写开篇（约 800 字）" @click="aiDraft">
              {{ aiBusy ? 'AI 写作中…' : '✦ 让 AI 试写本章' }}
            </button>
            <button class="btn btn-neon btn-lg" :disabled="loading || !result.text" @click="copy">⧉ 复制上下文包</button>
          </div>
          <pre class="ctx-pre" :class="{ 'ctx-loading': loading }">{{ result.text || '（生成中…）' }}</pre>
        </div>
      </div>

      <!-- AI 试写结果 -->
      <div v-if="aiBusy || aiText || aiError" class="panel" style="margin-top: 14px">
        <div class="ctx-head">
          <h2 class="sec-title">✦ AI 试写本章（DeepSeek）</h2>
          <span class="ctx-count">{{ aiMeta }}</span>
          <button class="btn btn-sm" :disabled="aiBusy" @click="aiDraft">{{ aiBusy ? '生成中…' : '重新生成' }}</button>
          <button class="btn btn-neon btn-sm" :disabled="!aiText" @click="copyAiDraft">⧉ 复制正文</button>
        </div>
        <div v-if="aiBusy" class="ai-loading">
          <div class="loader"></div>
          <span>DeepSeek 正在按上下文包试写本章开篇（约 800 字）…</span>
        </div>
        <div v-if="aiError" class="ai-error">⚠ {{ aiError }}</div>
        <pre v-if="aiText" class="ctx-pre" style="max-height: 460px">{{ aiText }}</pre>
        <p v-if="aiText" class="hint" style="margin-top: 8px">
          满意的话：复制正文 → 去「写作台」选对应章节粘贴；或在写作台打开「✦ AI 助手 → 按本章摘要写初稿」，直接生成并追加进当前章节。
        </p>
      </div>
    </template>
  </section>
</template>
