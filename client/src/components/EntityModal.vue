<script setup>
import { reactive, ref, computed, watch } from 'vue';
import { useAppStore } from '../store.js';
import { SCHEMAS } from '../schemas.js';
import { api } from '../api.js';
import { truncate } from '../utils.js';

const store = useAppStore();
const form = reactive({});
const saving = ref(false);
const aiBusy = ref(false);

const schema = computed(() => (store.modal.type ? SCHEMAS[store.modal.type] : null));
const item = computed(() => store.modal.item);
const isEdit = computed(() => !!(item.value && item.value.id));

// AI 补全空字段：适用于资料类卡片（人物 / 世界观 / 伏笔 / 时间线 / 记忆）
const AI_FILLABLE = ['character', 'setting', 'foreshadow', 'timeline', 'memory'];
const aiEnabled = computed(() => AI_FILLABLE.includes(store.modal.type));
// 资料库：输入标题 / 简介 → 检索真实史料（中文维基 + 项目资料库）→ 完善整条资料
const libraryEnrichEnabled = computed(() => store.modal.type === 'library');

// 打开弹窗时按 schema 字段初始化表单
watch(
  () => store.modal,
  (m) => {
    if (!m.open || !m.type) return;
    const sc = SCHEMAS[m.type];
    if (!sc) return;
    Object.keys(form).forEach((k) => delete form[k]);
    for (const f of sc.fields) {
      const def = sc.defaults ? sc.defaults[f.k] : undefined;
      let v;
      if (m.item && m.item[f.k] !== undefined && m.item[f.k] !== null) v = m.item[f.k];
      else if (def !== undefined) v = def;
      else v = f.type === 'checkbox' ? false : '';
      if (f.type === 'checkbox') v = !!v;
      form[f.k] = v;
    }
  },
  { immediate: true }
);

function optionsFor(f) {
  if (f.options === 'chapters') {
    return [{ v: '', l: '（不关联）' }, ...store.chapters.map((c) => ({ v: c.id, l: c.title || '未命名章节' }))];
  }
  return (f.options || []).map((o) => (typeof o === 'object' ? o : { v: o, l: o }));
}

function isFull(f) {
  return !f.half || f.type === 'textarea' || f.type === 'checkbox';
}

async function submit() {
  if (saving.value) return;
  const sc = schema.value;
  if (!sc) return;
  for (const f of sc.fields) {
    const v = form[f.k];
    if (f.req && !String(v === undefined || v === null ? '' : v).trim()) {
      store.toast(`请填写「${f.label}」`, 'err');
      const el = document.getElementById('f_' + f.k);
      if (el) el.focus();
      return;
    }
  }
  saving.value = true;
  try {
    const payload = {};
    for (const f of sc.fields) {
      let v = form[f.k];
      if (typeof v === 'string') v = v.trim();
      if (f.type === 'number') v = Number(v) || 0;
      payload[f.k] = v;
    }
    if (store.modal.type === 'project') {
      await store.createProject(payload);
    } else {
      await store.saveEntity(store.modal.type, payload);
    }
  } catch (e) {
    store.toast(e.message || '保存失败', 'err');
  } finally {
    saving.value = false;
  }
}

async function deleteChapter() {
  if (!item.value || !item.value.id) return;
  const ok = await store.removeEntity('chapters', item.value.id);
  if (ok) store.closeModal();
}

/* ---------- AI 补全空字段（DeepSeek） ---------- */

// 通用：把一组空字段交给 DeepSeek 按 JSON 补全（每个字段 15—90 字），返回成功补全的字段数
async function fillFields(p, sc, filled, empty) {
  const system =
    `你是历史小说《${p.title || '未命名'}》的高级设定助手。` +
    (p.era ? `时代：${p.era}。` : '') +
    (p.logline ? `本书主线梗概：${p.logline}。` : '') +
    '要求：严格限定在本书时代与主线设定内，绝不串入其他朝代或他书人物与器物；内容具体、有画面、有性格反差或生活气；严禁简历式空话套话；每个字段 25—110 字；与已有字段及本书设定严格一致。';
  const filledTxt = filled.map(({ f, v }) => `- ${f.label}：${truncate(v, 300)}`).join('\n');
  const prompt =
    `卡片类型：${sc.title}\n` +
    (filledTxt ? `已有字段（不要输出，只作为依据）：\n${filledTxt}\n` : '') +
    `需要补全的字段（只输出这些字段）：\n` +
    empty.map((f) => `- ${f.k}（${f.label}${f.ph ? '，' + f.ph : ''}）`).join('\n') +
    `\n只返回一个 JSON 对象，key 为字段名，value 为补全后的字符串；不要输出已有字段，不要 markdown 代码块，不要解释。`;
  const res = await api.post('/ai/chat', { system, prompt, json: true, temperature: 0.55, max_tokens: 1400 });
  let raw = String(res.content || '').trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  let obj = null;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        obj = JSON.parse(m[0]);
      } catch (e2) {
        obj = null;
      }
    }
  }
  if (!obj || typeof obj !== 'object') throw new Error('AI 返回格式无法解析，请重试');
  let n = 0;
  for (const f of empty) {
    const v = obj[f.k];
    if (typeof v === 'string' && v.trim()) {
      form[f.k] = v.trim();
      n++;
    }
  }
  return n;
}

// 世界观设定：把「设定内容(content)」扩充/优化到 500 字以上（空则从零撰写，短则原地扩充）
async function aiExpandSettingContent(p, curContent) {
  const title = String(form.title || '').trim();
  const cat = String(form.category || '').trim();
  const tags = String(form.tags || '').trim();
  const source = String(form.source || '').trim();
  const system =
    `你是长篇历史小说《${p.title || '未命名'}》的世界观撰稿人。` +
    (p.era ? `时代背景：${p.era}。` : '') +
    (p.logline ? `本书主线：${p.logline}。` : '') +
    '要求：严格贴合本书时代、货币制度与世界观，绝不串入其他朝代器物或他书设定；内容硬核、具体、算清利益链与成本，既能直接给正文提供画面和行话，也能服务于本书核心冲突与渐进实业/治军推进；杜绝空话套话与 AI 味，可带点市井烟火与冷幽默切口。';
  const prompt =
    `请为下面这条「世界观设定」撰写【设定内容】，硬性要求：正文不少于 500 个汉字（只多不少，务必写到 500 字以上再收尾）。\n` +
    `设定标题：${title || '（无标题，请自行拟定主题）'}\n` +
    (cat ? `分类：${cat}\n` : '') +
    (tags ? `标签：${tags}\n` : '') +
    (source ? `来源/依据：${source}\n` : '') +
    (curContent
      ? `已有内容（在其基础上扩充、细化、补足到 500 字以上，不得删除或推翻已有要点，不得与已有信息矛盾）：\n${curContent}\n`
      : '（当前内容为空，请依据标题与分类从零撰写）') +
    `\n输出要求：直接输出设定内容正文即可，不要标题、不要序号、不要 markdown、不要任何解释性文字。`;
  const res = await api.post('/ai/chat', { system, prompt, json: false, temperature: 0.5, max_tokens: 2600 });
  const text = String(res.content || '').trim();
  if (!text) throw new Error('AI 返回空内容');
  form.content = text;
}

async function aiFill() {
  if (aiBusy.value) return;
  const sc = schema.value;
  if (!sc) return;
  const p = store.project || {};
  const isSetting = store.modal.type === 'setting';

  const filled = [];
  const empty = [];
  for (const f of sc.fields) {
    if (['select', 'checkbox', 'number'].includes(f.type)) continue;
    if (f.k === 'url') continue;
    if (store.modal.type === 'memory' && f.k === 'date') continue;
    const v = String(form[f.k] === undefined || form[f.k] === null ? '' : form[f.k]).trim();
    if (v) filled.push({ f, v });
    else empty.push(f);
  }

  // ===== 世界观：设定内容每次优化/扩充到 500 字以上 =====
  if (isSetting) {
    const curContent = String(form.content === undefined || form.content === null ? '' : form.content).trim();
    const needExpand = curContent.length < 500;
    const otherEmpty = empty.filter((f) => f.k !== 'content');
    if (!needExpand && !otherEmpty.length) {
      store.toast('设定内容已达 500 字以上，且无空字段，无需补全');
      return;
    }
    aiBusy.value = true;
    try {
      if (needExpand) await aiExpandSettingContent(p, curContent);
      if (otherEmpty.length) await fillFields(p, sc, filled, otherEmpty);
      const msgs = [];
      if (needExpand) msgs.push('设定内容已扩充到 500 字以上');
      if (otherEmpty.length) msgs.push(`补全 ${otherEmpty.length} 个空字段`);
      store.toast(msgs.join('，') + '。确认或修改后点「保存」');
    } catch (e) {
      store.toast('AI 补全失败：' + (e.message || '未知错误'), 'err');
    } finally {
      aiBusy.value = false;
    }
    return;
  }

  // ===== 其他类型：只补全空字段 =====
  if (!empty.length) {
    store.toast('没有空字段可以补全');
    return;
  }
  aiBusy.value = true;
  try {
    const n = await fillFields(p, sc, filled, empty);
    if (n) store.toast(`AI 已补全 ${n} 个字段，确认或修改后点「保存」`);
    else store.toast('AI 没有返回可用的字段，请重试', 'err');
  } catch (e) {
    store.toast('AI 补全失败：' + (e.message || '未知错误'), 'err');
  } finally {
    aiBusy.value = false;
  }
}

/* ---------- 资料库：根据简介完善（查史实） ---------- */
async function aiEnrichLibrary() {
  if (aiBusy.value) return;
  const title = String(form.title || '').trim();
  if (!title) {
    store.toast('请先填「资料标题」或关键词（如重要历史事件、制度、人物或地名），AI 会按它检索真实史料并完善', 'err');
    const el = document.getElementById('f_title');
    if (el) el.focus();
    return;
  }
  aiBusy.value = true;
  try {
    const res = await api.post(`/projects/${store.currentId}/ai/library-enrich`, {
      title,
      brief: String(form.excerpt || '').trim().slice(0, 1000),
      category: form.category,
    });
    const f = res.fields || {};
    if (f.category) form.category = f.category;
    if (f.source) form.source = f.source;
    if (f.tags) form.tags = f.tags;
    if (f.excerpt) form.excerpt = f.excerpt;
    if (f.note) form.note = f.note;
    if (f.url && !String(form.url || '').trim()) form.url = f.url;
    const refTxt = (res.refs || []).map((r) => r.title).slice(0, 2);
    if (refTxt.length) {
      store.toast(`已参考「${refTxt.join('」「')}」${(res.localRefs || []).length ? ' + 项目资料库' : ''} 完善，请核对后保存`);
    } else {
      store.toast('未检索到外部百科，已按公认史实完善（标「待核」处请核对）');
    }
  } catch (e) {
    store.toast('完善失败：' + (e.message || '未知错误'), 'err');
  } finally {
    aiBusy.value = false;
  }
}
</script>

<template>
  <div v-if="store.modal.open && schema" class="modal-mask" @click.self="store.closeModal()">
    <div class="modal" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>{{ isEdit ? '编辑' : '新建' }} · {{ schema.title }}</h2>
        <div style="display: flex; align-items: center; gap: 8px">
          <button
            v-if="aiEnabled"
            class="btn btn-sm btn-ai"
            :disabled="aiBusy"
            :title="store.modal.type === 'setting' ? '让 DeepSeek 补全空字段，并把「设定内容」扩充/优化到 500 字以上（已有要点保留、不推翻）' : '让 DeepSeek 补全表单里还空着的字段（已有内容不动）'"
            @click="aiFill"
          >
            {{ aiBusy ? 'AI 处理中…' : store.modal.type === 'setting' ? '✦ AI 补全 / 优化设定' : '✦ AI 补全空字段' }}
          </button>
          <button
            v-if="libraryEnrichEnabled"
            class="btn btn-sm btn-ai"
            :disabled="aiBusy"
            title="填一个资料标题或一段简介，AI 会检索中文维基百科等真实史料 + 项目资料库，把分类、来源、标签、内容摘录、备注一次完善（可再改后保存）"
            @click="aiEnrichLibrary"
          >
            {{ aiBusy ? '考据完善中…' : '✦ 根据简介完善（查史实）' }}
          </button>
          <button class="icon-btn" title="关闭 (Esc)" @click="store.closeModal()">✕</button>
        </div>
      </div>
      <div class="modal-body">
        <component
          :is="f.type === 'checkbox' ? 'div' : 'label'"
          v-for="f in schema.fields"
          :key="f.k"
          class="field"
          :class="{ full: isFull(f) }"
        >
          <template v-if="f.type === 'checkbox'">
            <label class="toggle" style="padding: 4px 0">
              <input type="checkbox" v-model="form[f.k]" />
              <span class="tk"></span>
              <span class="tt">
                <b>{{ f.label }}</b>
                <small v-if="f.hint">{{ f.hint }}</small>
              </span>
            </label>
          </template>
          <template v-else>
            <span class="flabel">{{ f.label }}<b v-if="f.req"> *</b></span>
            <textarea
              v-if="f.type === 'textarea'"
              :id="'f_' + f.k"
              v-model="form[f.k]"
              class="inp"
              :rows="f.rows || 3"
              :placeholder="f.ph || ''"
            ></textarea>
            <select v-else-if="f.type === 'select'" :id="'f_' + f.k" v-model="form[f.k]" class="inp">
              <option v-for="o in optionsFor(f)" :key="o.v" :value="o.v">{{ o.l }}</option>
            </select>
            <input
              v-else-if="f.type === 'number'"
              :id="'f_' + f.k"
              v-model.number="form[f.k]"
              class="inp"
              type="number"
              :placeholder="f.ph || ''"
            />
            <input
              v-else
              :id="'f_' + f.k"
              v-model="form[f.k]"
              class="inp"
              :placeholder="f.ph || ''"
              @keydown.enter.prevent="submit"
            />
          </template>
        </component>
      </div>
      <div class="modal-foot">
        <button v-if="isEdit && store.modal.type === 'chapter'" class="btn btn-danger foot-left" @click="deleteChapter">删除本章</button>
        <button class="btn" @click="store.closeModal()">取消</button>
        <button class="btn btn-neon" :disabled="saving" @click="submit">{{ saving ? '保存中…' : '保存' }}</button>
      </div>
    </div>
  </div>
</template>
