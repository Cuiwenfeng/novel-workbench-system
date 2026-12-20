<script setup>
import { ref, computed } from 'vue';
import { useAppStore } from '../store.js';
import { api } from '../api.js';
import { splitTags } from '../utils.js';

const store = useAppStore();
const q = ref('');
const f = ref('全部');
const FILTERS = ['全部', '大纲', '设定', '素材', '史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '其他'];
const UPLOAD_CATS = ['大纲', '设定', '素材', '史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '其他'];
const ACCEPT = '.txt,.md,.markdown,.json,.csv,.docx';

const list = computed(() => {
  const kw = q.value.trim().toLowerCase();
  return store.library.filter((l) => {
    if (f.value !== '全部' && l.category !== f.value) return false;
    if (!kw) return true;
    return ['title', 'excerpt', 'category', 'tags', 'source', 'note'].some((k) => String(l[k] || '').toLowerCase().includes(kw));
  });
});

/* ---------------- 上传文件到资料库 ---------------- */
const uploadOpen = ref(false);
const uploadCat = ref('大纲');
const picked = ref([]);
const uploading = ref(false);
const uploadMsg = ref('');
const uploadErr = ref(false);
const fileInput = ref(null);

function openUpload() {
  uploadCat.value = '大纲';
  picked.value = [];
  uploadMsg.value = '';
  uploadErr.value = false;
  uploadOpen.value = true;
}

function closeUpload() {
  if (uploading.value) return;
  uploadOpen.value = false;
  picked.value = [];
  uploadMsg.value = '';
}

function onFiles(e) {
  picked.value = Array.from((e.target && e.target.files) || []);
  uploadMsg.value = '';
  uploadErr.value = false;
}

async function doUpload() {
  if (uploading.value) return;
  if (!picked.value.length) {
    store.toast('请先选择要上传的文件', 'err');
    return;
  }
  uploading.value = true;
  uploadMsg.value = '';
  uploadErr.value = false;
  try {
    const fd = new FormData();
    fd.append('category', uploadCat.value);
    picked.value.forEach((file) => fd.append('files', file, file.name));
    const res = await api.upload(`/projects/${store.currentId}/library/upload`, fd);
    await store.reload('library');
    const errs = res.errors || [];
    store.toast(`已导入 ${res.count} 条资料` + (errs.length ? `，跳过 ${errs.length} 个文件` : ''));
    if (errs.length) {
      uploadMsg.value = '部分文件未导入：' + errs.join('；');
      uploadErr.value = true;
    } else {
      uploadOpen.value = false;
      picked.value = [];
    }
    if (f.value !== '全部' && f.value !== uploadCat.value) f.value = '全部';
  } catch (e) {
    uploadMsg.value = e.message || '上传失败';
    uploadErr.value = true;
    store.toast('上传失败：' + (e.message || '未知错误'), 'err');
  } finally {
    uploading.value = false;
  }
}

function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}
</script>

<template>
  <section class="view">
    <div class="toolbar panel">
      <div class="search-box">
        <span class="s-ico">⌕</span>
        <input v-model="q" placeholder="搜索资料 / 摘录 / 标签…" autocomplete="off" />
      </div>
      <div class="seg">
        <button v-for="o in FILTERS" :key="o" :class="{ active: f === o }" @click="f = o">{{ o }}</button>
      </div>
      <div class="spacer"></div>
      <button class="btn" title="上传 txt / md / json / csv / docx，解析成资料条目" @click="openUpload">⇧ 上传文件</button>
      <button class="btn btn-neon" @click="store.openModal('library')">＋ 新建资料</button>
    </div>

    <p class="hint" style="margin: 10px 4px 0">
      资料库里的条目可在「上下文包」勾选「资料库」后一并注入给 AI。上传的 .txt / .md / .docx 会解析成文本资料；.json 数组会批量导入为多条。上传的大纲可先在「资料库」里查看，再由 AI 按大纲完善人物、设定与章节。
    </p>

    <div v-if="list.length" class="card-grid">
      <div v-for="l in list" :key="l.id" class="entity-card">
        <div class="card-top">
          <span class="badge badge-cyan">{{ l.category || '其他' }}</span>
          <span v-for="t in splitTags(l.tags)" :key="t" class="badge badge-dim">{{ t }}</span>
        </div>
        <h3 class="card-title">{{ l.title || '未命名资料' }}</h3>
        <p class="card-desc clamp">{{ l.excerpt }}</p>
        <div v-if="l.source" class="card-src">来源：{{ l.source }}</div>
        <div v-if="l.note" class="card-src">备注：{{ l.note }}</div>
        <div v-if="l.url">
          <a :href="l.url" target="_blank" rel="noopener" style="color: var(--cyan); font-size: 12px">打开原文 ↗</a>
        </div>
        <div class="card-actions">
          <button class="btn btn-sm" @click="store.openModal('library', l)">查看 / 编辑</button>
          <button class="btn btn-sm btn-danger" @click="store.removeEntity('library', l.id)">删除</button>
        </div>
      </div>
    </div>

    <div v-else class="empty">
      <div class="em-ico">✦</div>
      <h3>{{ store.library.length ? '没有匹配的资料' : '资料库还是空的' }}</h3>
      <p>把史料、摘录、考据都收进来；也可以直接上传大纲、设定文档（txt / md / docx / json）。</p>
      <div style="display: flex; gap: 10px; justify-content: center">
        <button class="btn btn-neon" @click="store.openModal('library')">＋ 新建资料</button>
        <button class="btn" @click="openUpload">⇧ 上传文件</button>
      </div>
    </div>

    <!-- 上传弹窗 -->
    <div v-if="uploadOpen" class="modal-mask" @click.self="closeUpload">
      <div class="modal" style="width: min(580px, 95vw)" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>上传文件到资料库</h2>
          <button class="icon-btn" title="关闭" @click="closeUpload">✕</button>
        </div>
        <div class="modal-body" style="display: flex; flex-direction: column; gap: 14px">
          <label class="field full">
            <span class="flabel">归入分类</span>
            <select v-model="uploadCat" class="inp">
              <option v-for="c in UPLOAD_CATS" :key="c" :value="c">{{ c }}</option>
            </select>
          </label>
          <div class="field full">
            <span class="flabel">选择文件（支持 .txt / .md / .json / .csv / .docx，单个 ≤ 10MB，最多 10 个）</span>
            <input ref="fileInput" class="inp" style="padding: 8px" type="file" multiple :accept="ACCEPT" @change="onFiles" />
            <div v-if="picked.length" class="hint" style="margin-top: 6px">
              已选 {{ picked.length }} 个：
              <template v-for="(p, i) in picked" :key="p.name + i">{{ p.name }}（{{ fmtSize(p.size) }}）{{ i < picked.length - 1 ? '、' : '' }}</template>
            </div>
            <div class="hint" style="margin-top: 6px">
              .json 若为数组 <code>[{ "title": "...", "excerpt": "..." }]</code> 会批量导入为多条资料；其余文本文件每个生成一条资料（中文自动识别 UTF-8 / GBK）。
            </div>
          </div>
          <div v-if="uploadMsg" class="hint" :style="{ color: uploadErr ? 'var(--red)' : '' }">{{ uploadMsg }}</div>
        </div>
        <div class="modal-foot">
          <button class="btn" :disabled="uploading" @click="closeUpload">取消</button>
          <button class="btn btn-neon" :disabled="uploading || !picked.length" @click="doUpload">
            {{ uploading ? '上传解析中…' : '上传并解析' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
