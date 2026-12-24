<script setup>
import { reactive, ref, watch, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { fmtNum, fmtTime } from '../utils.js';

const store = useAppStore();
const router = useRouter();

const form = reactive({ title: '', volume: '', era: '', logline: '', targetWords: 0, dailyGoal: 0 });
const fileInput = ref(null);
const importing = ref(false);
const saving = ref(false);

watch(
  () => store.project,
  (p) => {
    if (!p) return;
    form.title = p.title || '';
    form.volume = p.volume || '';
    form.era = p.era || '';
    form.logline = p.logline || '';
    form.targetWords = p.targetWords || 0;
    form.dailyGoal = p.dailyGoal || 0;
  },
  { immediate: true }
);

async function saveMeta() {
  if (!form.title.trim()) {
    store.toast('书名不能为空', 'err');
    return;
  }
  saving.value = true;
  try {
    await store.updateProjectMeta({
      title: form.title.trim(),
      volume: form.volume,
      era: form.era,
      logline: form.logline,
      targetWords: Number(form.targetWords) || 0,
      dailyGoal: Number(form.dailyGoal) || 1,
    });
  } catch (e) {
    store.toast('保存失败：' + e.message, 'err');
  } finally {
    saving.value = false;
  }
}

function exportUrl(kind) {
  return `/api/projects/${store.currentId}/export/${kind}`;
}

function pickFile() {
  if (fileInput.value) fileInput.value.click();
}

async function onFile(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  importing.value = true;
  try {
    const text = await file.text();
    await store.importProject(text);
    router.push('/');
  } catch (err) {
    store.toast('导入失败：' + err.message, 'err');
  } finally {
    importing.value = false;
  }
}

async function onDelete() {
  const ok = await store.deleteProject(store.currentId);
  if (ok) router.push('/');
}

/* ---------------- AI 助手（DeepSeek）状态与连接测试 ---------------- */
const aiInfo = ref({ configured: false, model: '', keyHint: '' });
const aiTesting = ref(false);
const aiTestResult = ref('');
const aiTestError = ref(false);

async function loadAiStatus() {
  try {
    aiInfo.value = await api.get('/ai/status');
  } catch (e) {
    aiInfo.value = { configured: false, model: '', keyHint: '' };
  }
}

async function testAi() {
  if (aiTesting.value) return;
  aiTesting.value = true;
  aiTestResult.value = '';
  aiTestError.value = false;
  try {
    const res = await api.post('/ai/chat', { prompt: '请只回复四个字：连接成功', max_tokens: 16, temperature: 0 });
    aiTestResult.value = '连接成功：' + String(res.content || '').slice(0, 30) + '（' + (res.model || 'deepseek') + '）';
  } catch (e) {
    aiTestResult.value = '连接失败：' + (e.message || '未知错误');
    aiTestError.value = true;
  } finally {
    aiTesting.value = false;
  }
}

onMounted(loadAiStatus);
</script>

<template>
  <section class="view">
    <div class="vault-grid">
      <!-- 作品信息 -->
      <div class="panel">
        <h2 class="sec-title">作品信息</h2>
        <div class="form-grid">
          <label class="field">
            <span class="flabel">书名</span>
            <input id="m_title" v-model="form.title" class="inp" />
          </label>
          <label class="field">
            <span class="flabel">卷名</span>
            <input id="m_volume" v-model="form.volume" class="inp" />
          </label>
          <label class="field">
            <span class="flabel">时代背景</span>
            <input id="m_era" v-model="form.era" class="inp" />
          </label>
          <label class="field">
            <span class="flabel">本卷目标字数</span>
            <input id="m_targetWords" v-model.number="form.targetWords" class="inp" type="number" />
          </label>
          <label class="field">
            <span class="flabel">每日码字目标</span>
            <input id="m_dailyGoal" v-model.number="form.dailyGoal" class="inp" type="number" />
          </label>
          <label class="field full">
            <span class="flabel">一句话梗概</span>
            <input id="m_logline" v-model="form.logline" class="inp" />
          </label>
        </div>
        <div style="margin-top: 14px">
          <button class="btn btn-neon" :disabled="saving" @click="saveMeta">{{ saving ? '保存中…' : '保存作品信息' }}</button>
        </div>
      </div>

      <!-- 数据与备份 -->
      <div class="panel">
        <h2 class="sec-title">数据与备份</h2>
        <div class="vault-actions">
          <a class="btn" :href="exportUrl('json')">⇩ 导出 JSON 备份</a>
          <button class="btn" :disabled="importing" @click="pickFile">{{ importing ? '导入中…' : '⇧ 导入 JSON' }}</button>
          <input ref="fileInput" type="file" accept=".json,application/json" hidden @change="onFile" />
          <a class="btn" :href="exportUrl('markdown')">⇩ 导出全书 Markdown</a>
          <a class="btn" :href="exportUrl('txt')">⇩ 导出纯文本 TXT（投稿版）</a>
          <a class="btn" :href="exportUrl('memory')">⇩ 导出记忆同步文件</a>
        </div>
        <div class="vault-actions" style="margin-bottom: 0">
          <button class="btn btn-danger" @click="store.resetProject()">重置为示例数据</button>
          <button class="btn btn-danger" @click="store.clearProject()">清空全部内容</button>
          <button class="btn btn-danger" @click="onDelete">删除当前作品</button>
        </div>
        <p class="hint" style="margin-top: 12px">
          所有章节、人物、设定、记忆都实时存在本机 MongoDB（库名 <code>novel_workbench</code>）。导出的 JSON 兼容单文件工作台备份格式；「记忆同步文件」可另存为 <code>novel-workbench/MEMORY.md</code>，作为 WorkBuddy 的长期记忆来源。
        </p>
        <div class="vault-list">
          <div class="kv">
            <b>当前数据量</b>
            <span>
              {{ store.chapters.length }} 章 · {{ store.characters.length }} 人物 · {{ store.settings.length }} 设定 ·
              {{ store.timeline.length }} 事件 · {{ store.foreshadow.length }} 伏笔 · {{ store.library.length }} 资料 ·
              {{ store.memory.length }} 记忆
            </span>
          </div>
          <div class="kv">
            <b>总字数</b>
            <span>{{ fmtNum(store.totalWords) }} 字（目标 {{ fmtNum(store.project ? store.project.targetWords : 0) }}）</span>
          </div>
          <div class="kv">
            <b>最后更新</b>
            <span>{{ fmtTime(store.project && store.project.updatedAt) }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- AI 助手（DeepSeek） -->
    <div class="panel" style="margin-top: 14px">
      <h2 class="sec-title">AI 助手（DeepSeek）</h2>
      <div class="vault-list">
        <div class="kv">
          <b>当前模型</b>
          <span>
            {{ aiInfo.model || 'deepseek-flash' }}<template v-if="aiInfo.writeModel && aiInfo.writeModel !== aiInfo.model">（写作：{{ aiInfo.writeModel }}）</template> ·
            <span :style="{ color: aiInfo.configured ? 'var(--green)' : 'var(--red)' }">{{ aiInfo.configured ? 'Key 已配置（' + aiInfo.keyHint + '）' : '未配置 DEEPSEEK_API_KEY' }}</span>
          </span>
        </div>
        <div class="kv">
          <b>用在哪</b>
          <span>写作台「✦ AI 助手」（戏剧脚本 / 戏台排演 / 两幕写整章 / 🔥 去AI提趣味 / 续写 / 精细润色 / 独立审稿门禁 / 🔍 跨章事实互审，默认智能关联总纲切片与三层长记忆）；记忆库「🧠 10章自动压缩里程碑」；写作台摘要框「✦ AI 提炼摘要」；人物 / 世界观 / 伏笔 / 时间线 / 记忆弹窗「✦ AI 补全空字段」。</span>
        </div>
        <div class="kv">
          <b>Key 配置</b>
          <span>在 <code>server/.env</code> 的 <code>DEEPSEEK_API_KEY</code>（只存后端，不会下发到浏览器；所有 AI 请求经后端代理转发 DeepSeek）。改完重启服务。</span>
        </div>
      </div>
      <div class="vault-actions" style="margin-top: 12px; margin-bottom: 0; align-items: center">
        <button class="btn" :disabled="aiTesting" @click="testAi">{{ aiTesting ? '测试中…' : '测试连接' }}</button>
        <span v-if="aiTestResult" class="hint" :style="{ color: aiTestError ? 'var(--red)' : 'var(--green)' }">{{ aiTestResult }}</span>
      </div>
    </div>

    <!-- 使用说明 -->
    <div class="panel" style="margin-top: 14px">
      <h2 class="sec-title">使用说明 · 写小说的工作流</h2>
      <div class="vault-list">
        <div class="kv">
          <b>① 写作台</b>
          <span>左边选章节，中间写正文，底部填「本章摘要」。正文每 0.5 秒防抖自动 PATCH 到后端，服务端重算字数并累计今日码字；章节目录里状态分草稿 / 修订 / 定稿。</span>
        </div>
        <div class="kv">
          <b>② 资料库</b>
          <span>人物库、世界观、时间线、伏笔台、资料库五个模块，全部落 MongoDB。人物卡标「在场」才会被注入上下文包；伏笔标「未回收」会持续提醒你（侧栏徽标）。</span>
        </div>
        <div class="kv">
          <b>③ 长期记忆</b>
          <span>记忆库记录世界状态、角色状态、剧情决策、写作约定和章节摘要。每章写完写一条摘要，跨章一致性就有了保障。</span>
        </div>
        <div class="kv">
          <b>④ 上下文包</b>
          <span>选章节 → 勾模块 → 复制。后端按模块拼装 Markdown（约 2500 字、2000 tokens），粘贴给 AI 续写 / 改稿 / 讨论，比一次只丢一章正文稳得多。</span>
        </div>
        <div class="kv">
          <b>⑤ 多作品</b>
          <span>侧栏顶部可切换 / 新建作品（＋ 按钮），每部作品的数据互相隔离；导入 JSON 会创建成一部新作品。</span>
        </div>
      </div>
    </div>
  </section>
</template>
