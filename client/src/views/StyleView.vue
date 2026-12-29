<script setup>
import { ref, computed, watch, onMounted } from 'vue';
import { useAppStore } from '../store.js';
import { api } from '../api.js';

const store = useAppStore();
const style = ref(null);
const presets = ref({ labels: {}, presets: {} });
const loading = ref(false);
const editing = ref(false);
const cloning = ref(false);
const busy = ref(false);
const presetPick = ref('default');
const cloneFrom = ref('');
const form = ref({});

const GROUPS = [
  { key: 'styleDna', label: '文风灵魂', badge: 'badge-cyan', hint: '骨 / 爽 / 魂 / 肉 / 主角定位，决定 AI 下笔底色' },
  { key: 'demos', label: '❌ AI腔死水 vs ✅ 活人好戏', badge: 'badge-violet', hint: '正反对比例句，让模型吃透手感' },
  { key: 'coolPoints', label: '爽点清单', badge: 'badge-gold', hint: '分镜脚本与审稿轮换检查的爽点类型' },
  { key: 'craftRules', label: '番茄爆款写法规范', badge: 'badge-violet', hint: '首页见山 / 黄金三章 / 章章留钩 / 金手指参与剧情 / 情绪曲线 / 手机端排版' },
  { key: 'rules', label: '事实与逻辑红线', badge: 'badge-cyan', hint: '细纲边界、数字口径、时代合规' },
  { key: 'addressRules', label: '称呼铁律', badge: 'badge-pink', hint: '本书专属人物称谓，杜绝串味' },
  { key: 'eraRules', label: '史实 / 地理 / 器物禁区', badge: 'badge-red', hint: '本书时代与平台合规硬禁区' },
  { key: 'aiFlavorRules', label: 'AI 腔死穴（自定义）', badge: 'badge-dim', hint: '留空则使用全书通用六条 AI 腔死穴' },
  { key: 'banWords', label: '按书追加禁用词', badge: 'badge-red', hint: '代码级硬扫描，命中即标 high' },
  { key: 'reviewRules', label: '审稿附加条款', badge: 'badge-gold', hint: '独立审稿门禁第 9 条，按书注入' },
  { key: 'repairRules', label: '修稿附加条款', badge: 'badge-green', hint: '定向外科修稿铁律第 4 条，按书注入' },
];

const otherProjects = computed(() => store.projects.filter((p) => p.id !== store.currentId));
const presetOptions = computed(() => Object.keys(presets.value.labels || {}));

async function load() {
  if (!store.currentId) { style.value = null; return; }
  loading.value = true;
  try {
    const [s, p] = await Promise.all([
      api.get(`/projects/${store.currentId}/style`),
      api.get('/projects/styles/presets'),
    ]);
    style.value = s;
    presets.value = p;
    presetPick.value = s.preset && p.labels?.[s.preset] ? s.preset : 'default';
  } catch (e) {
    store.toast('加载写作风格失败：' + (e.message || '未知错误'), 'err');
  } finally {
    loading.value = false;
  }
}

onMounted(load);
watch(() => store.currentId, load);

function openEdit() {
  if (!style.value) return;
  const s = style.value;
  form.value = {
    name: s.name || '',
    genre: s.genre || '',
    tone: s.tone || '',
    chapterWords: s.chapterWords || 2500,
    targetWords: s.targetWords || 2800,
    coolPoints: (s.coolPoints || []).join('\n'),
    craftRules: (s.craftRules || []).join('\n'),
    rules: (s.rules || []).join('\n'),
    addressRules: (s.addressRules || []).join('\n'),
    eraRules: (s.eraRules || []).join('\n'),
    aiFlavorRules: (s.aiFlavorRules || []).join('\n'),
    banWords: (s.banWords || []).join('\n'),
    reviewRules: (s.reviewRules || []).join('\n'),
    repairRules: (s.repairRules || []).join('\n'),
    notes: s.notes || '',
  };
  editing.value = true;
}

const splitLines = (v) => String(v || '').split('\n').map((x) => x.trim()).filter(Boolean);

async function saveEdit() {
  if (!store.currentId || busy.value) return;
  busy.value = true;
  try {
    const f = form.value;
    const updated = await api.patch(`/projects/${store.currentId}/style`, {
      name: f.name, genre: f.genre, tone: f.tone,
      chapterWords: Number(f.chapterWords) || 2500,
      targetWords: Number(f.targetWords) || 2800,
      preset: 'custom',
      coolPoints: splitLines(f.coolPoints),
      craftRules: splitLines(f.craftRules),
      rules: splitLines(f.rules),
      addressRules: splitLines(f.addressRules),
      eraRules: splitLines(f.eraRules),
      aiFlavorRules: splitLines(f.aiFlavorRules),
      banWords: splitLines(f.banWords),
      reviewRules: splitLines(f.reviewRules),
      repairRules: splitLines(f.repairRules),
      notes: f.notes,
    });
    style.value = updated;
    editing.value = false;
    store.toast('写作风格已保存，仅作用于当前作品');
  } catch (e) {
    store.toast('保存失败：' + (e.message || '未知错误'), 'err');
  } finally {
    busy.value = false;
  }
}

async function resetPreset() {
  if (!store.currentId || busy.value) return;
  busy.value = true;
  try {
    style.value = await api.post(`/projects/${store.currentId}/style/reset`, { preset: presetPick.value });
    store.toast('已恢复预设：' + (presets.value.labels?.[presetPick.value] || presetPick.value));
  } catch (e) {
    store.toast('恢复预设失败：' + (e.message || '未知错误'), 'err');
  } finally {
    busy.value = false;
  }
}

async function doClone() {
  if (!store.currentId || !cloneFrom.value || busy.value) return;
  busy.value = true;
  try {
    style.value = await api.post(`/projects/${store.currentId}/style/clone`, { fromPid: cloneFrom.value });
    cloning.value = false;
    store.toast('已从《' + (otherProjects.value.find((p) => p.id === cloneFrom.value)?.title || '其他作品') + '》复制写作风格');
  } catch (e) {
    store.toast('复制风格失败：' + (e.message || '未知错误'), 'err');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="view">
    <div v-if="loading && !style" class="panel" style="padding: 30px; text-align: center; color: var(--muted)">正在读取本书写作风格…</div>

    <template v-else-if="style">
      <div class="toolbar panel">
        <span class="badge badge-cyan">按作品隔离</span>
        <b style="font-size: 14px">{{ style.name }}</b>
        <span class="badge badge-violet">{{ presets.labels?.[style.preset] || '自定义风格' }}</span>
        <div class="spacer"></div>
        <button class="btn btn-neon" @click="openEdit">✎ 编辑本书风格</button>
        <button class="btn" :disabled="!otherProjects.length" @click="cloneFrom = otherProjects[0]?.id || ''; cloning = true">⇧ 复制其他作品风格</button>
      </div>

      <div class="panel style-hero">
        <div class="sh-top">
          <div>
            <div class="sh-kicker">CURRENT BOOK STYLE · {{ store.projects.find((p) => p.id === store.currentId)?.title || '' }}</div>
            <h2>{{ style.tone || style.name }}</h2>
          </div>
          <div class="sh-meta">
            <span class="badge badge-dim">每章 ≥ {{ style.chapterWords }} 字</span>
            <span class="badge badge-dim">目标 {{ style.targetWords }} 字</span>
            <span class="badge badge-dim">{{ style.genre || '历史小说' }}</span>
          </div>
        </div>
        <div class="hint" style="margin-top: 10px">
          本风格<b style="color: var(--cyan)">只对当前作品生效</b>：AI 分镜脚本、按细纲写整章、续写、润色、审稿门禁、定向修稿与全书体检，均读取这一套配置；切换作品即切换风格，互不串味。通用六条 AI 腔死穴由系统共享，可在「AI 腔死穴（自定义）」中按书覆盖。
        </div>
        <div class="preset-bar">
          <span class="hint">恢复内置预设：</span>
          <select v-model="presetPick" class="style-select">
            <option v-for="k in presetOptions" :key="k" :value="k">{{ presets.labels[k] }}</option>
          </select>
          <button class="btn btn-sm" :disabled="busy" @click="resetPreset">恢复此预设</button>
        </div>
      </div>

      <div class="style-grid">
        <div v-for="g in GROUPS" :key="g.key" class="panel style-card">
          <div class="sc-head">
            <span class="badge" :class="g.badge">{{ g.label }}</span>
            <span class="sc-count">{{ (style[g.key] || []).length }} 条</span>
          </div>
          <div class="hint" style="margin: 6px 0 10px">{{ g.hint }}</div>
          <ol v-if="(style[g.key] || []).length" class="sc-list">
            <li v-for="(line, i) in style[g.key]" :key="i">{{ line }}</li>
          </ol>
          <div v-else class="hint" style="opacity: .6">
            {{ g.key === 'aiFlavorRules' ? '（未自定义，当前使用全局通用六条 AI 腔死穴）' : '（本书暂无此组规则，可在编辑中补充）' }}
          </div>
        </div>
      </div>

      <div class="panel" style="margin-top: 14px">
        <div class="hint"><b style="color: #cfe0f8">作者备注：</b>{{ style.notes || '—' }}</div>
      </div>
    </template>

    <div v-else class="empty">
      <div class="em-ico">◈</div>
      <h3>尚未选择作品</h3>
      <p>请先在左侧切换或新建一本作品，再设置其专属写作风格。</p>
    </div>

    <!-- 编辑弹窗 -->
    <div v-if="editing" class="modal-mask" @click.self="editing = false">
      <div class="modal style-modal">
        <div class="modal-head">
          <h2>✎ 编辑《{{ store.projects.find((p) => p.id === store.currentId)?.title }}》写作风格</h2>
          <button class="icon-btn" @click="editing = false">✕</button>
        </div>
        <div class="modal-body">
          <div class="field"><label>风格方案名</label><input v-model="form.name" /></div>
          <div class="field"><label>类目 / 标签</label><input v-model="form.genre" /></div>
          <div class="field full"><label>一句话调性</label><input v-model="form.tone" /></div>
          <div class="field"><label>每章最低字数（审稿门禁）</label><input v-model.number="form.chapterWords" type="number" min="500" /></div>
          <div class="field"><label>每章目标字数（AI 写作）</label><input v-model.number="form.targetWords" type="number" min="500" /></div>
          <div class="field full">
            <label>爽点清单（每行一条，供分镜与审稿轮换）</label>
            <textarea v-model="form.coolPoints" rows="3"></textarea>
          </div>
          <div class="field full">
            <label>番茄爆款写法规范（每行一条，注入写作与审稿；留空则不启用）</label>
            <textarea v-model="form.craftRules" rows="6"></textarea>
          </div>
          <div class="field full">
            <label>事实与逻辑红线（每行一条）</label>
            <textarea v-model="form.rules" rows="4"></textarea>
          </div>
          <div class="field full">
            <label>称呼铁律（每行一条）</label>
            <textarea v-model="form.addressRules" rows="5"></textarea>
          </div>
          <div class="field full">
            <label>史实 / 地理 / 器物禁区（每行一条）</label>
            <textarea v-model="form.eraRules" rows="5"></textarea>
          </div>
          <div class="field full">
            <label>AI 腔死穴自定义（每行一条；留空用通用六条）</label>
            <textarea v-model="form.aiFlavorRules" rows="3"></textarea>
          </div>
          <div class="field full">
            <label>按书追加禁用词（每行一个，代码级硬扫描）</label>
            <textarea v-model="form.banWords" rows="2"></textarea>
          </div>
          <div class="field full">
            <label>审稿附加条款（每行一条，注入审稿系统提示词）</label>
            <textarea v-model="form.reviewRules" rows="4"></textarea>
          </div>
          <div class="field full">
            <label>修稿附加条款（每行一条，注入修稿铁律）</label>
            <textarea v-model="form.repairRules" rows="3"></textarea>
          </div>
          <div class="field full"><label>备注</label><textarea v-model="form.notes" rows="2"></textarea></div>
        </div>
        <div class="modal-foot">
          <span class="hint">保存后立即对本书 AI 写作与审稿生效</span>
          <button class="btn" @click="editing = false">取消</button>
          <button class="btn btn-neon" :disabled="busy" @click="saveEdit">{{ busy ? '保存中…' : '保存风格' }}</button>
        </div>
      </div>
    </div>

    <!-- 复制风格弹窗 -->
    <div v-if="cloning" class="modal-mask" @click.self="cloning = false">
      <div class="modal" style="width: min(520px, 95vw)">
        <div class="modal-head"><h2>⇧ 从其他作品复制写作风格</h2><button class="icon-btn" @click="cloning = false">✕</button></div>
        <div class="modal-body" style="grid-template-columns: 1fr">
          <div class="field full">
            <label>来源作品（其风格将覆盖当前作品，当前风格变为自定义）</label>
            <select v-model="cloneFrom" class="style-select">
              <option v-for="p in otherProjects" :key="p.id" :value="p.id">{{ p.title }}</option>
            </select>
          </div>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="cloning = false">取消</button>
          <button class="btn btn-neon" :disabled="busy || !cloneFrom" @click="doClone">复制并应用</button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.style-hero { margin-top: 14px; }
.sh-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; flex-wrap: wrap; }
.sh-kicker { font-size: 11px; letter-spacing: .12em; color: var(--cyan); opacity: .85; margin-bottom: 6px; }
.sh-top h2 { font-size: 18px; font-weight: 700; color: var(--text); }
.sh-meta { display: flex; gap: 6px; flex-wrap: wrap; }
.preset-bar { display: flex; align-items: center; gap: 10px; margin-top: 14px; padding-top: 12px; border-top: 1px dashed rgba(94,234,255,.14); flex-wrap: wrap; }
.style-select { background: rgba(5,9,18,.75); color: var(--text); border: 1px solid var(--line2); border-radius: 8px; padding: 6px 10px; font-size: 12.5px; }
.style-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)); gap: 14px; margin-top: 14px; }
.style-card { padding: 14px 16px; }
.sc-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sc-count { font-size: 11px; color: var(--muted); font-family: var(--font-mono); }
.sc-list { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 7px; }
.sc-list li { font-size: 12.5px; line-height: 1.65; color: #cfe0f8; }
.sc-list li::marker { color: var(--cyan); }
.style-modal { width: min(1060px, 95vw); }
.style-modal .field label { font-size: 12px; }
.style-modal textarea { font-size: 12.5px; line-height: 1.6; }
</style>
