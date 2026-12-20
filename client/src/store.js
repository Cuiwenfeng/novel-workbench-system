import { defineStore } from 'pinia';
import { api } from './api.js';
import { countWords, dateStr } from './utils.js';
import { SCHEMAS } from './schemas.js';

// 应用状态：作品列表 + 当前作品的全部集合（一次性从 MongoDB 拉取，数据量小，读写都在本地 store 保持响应式）
export const useAppStore = defineStore('app', {
  state: () => ({
    booted: false,
    booting: false,
    bootError: '',
    projects: [],
    currentId: null,
    project: null,
    chapters: [],
    characters: [],
    settings: [],
    timeline: [],
    foreshadow: [],
    library: [],
    memory: [],
    activeChapterId: null,
    focus: false,
    loading: false,
    modal: { open: false, type: null, item: null },
    toasts: [],
    toastSeq: 0,
    saveLabel: '已自动保存',
    // 写作台挂载时注册的「立即落盘」回调，切作品 / 删除 / 重置前先调用，避免丢未保存的输入
    flushHook: null,
    ctx: {
      chapterId: null,
      mods: {
        meta: true,
        memCore: true,
        memSummaries: true,
        chapters: true,
        chars: true,
        settings: true,
        foreshadow: true,
        timeline: true,
        library: true,
        chapterSummary: true,
        chapterBody: false,
      },
    },
  }),

  getters: {
    todayKey: () => dateStr(),
    todayWords(state) {
      const log = (state.project && state.project.dailyLog) || {};
      return Number(log[dateStr()]) || 0;
    },
    totalWords(state) {
      return state.chapters.reduce((s, c) => s + countWords(c.content), 0);
    },
    activeChapter(state) {
      return state.chapters.find((c) => c.id === state.activeChapterId) || null;
    },
    presentCharacters(state) {
      return state.characters.filter((c) => c.status === '在场').length;
    },
    openForeshadow(state) {
      return state.foreshadow.filter((f) => f.status === '未回收').length;
    },
  },

  actions: {
    /* ---------------- toast / modal ---------------- */
    toast(msg, type = 'ok') {
      const id = ++this.toastSeq;
      this.toasts.push({ id, msg, type });
      setTimeout(() => {
        this.toasts = this.toasts.filter((t) => t.id !== id);
      }, 2600);
    },
    openModal(type, item = null) {
      this.modal = { open: true, type, item: item ? { ...item } : null };
    },
    closeModal() {
      this.modal = { open: false, type: null, item: null };
    },

    /* ---------------- 启动与作品切换 ---------------- */
    async boot() {
      if (this.booted || this.booting) return;
      this.booting = true;
      this.bootError = '';
      try {
        this.projects = await api.get('/projects');
        const saved = localStorage.getItem('wb_project_id');
        const target = this.projects.find((p) => p.id === saved) || this.projects[0];
        if (target) await this.selectProject(target.id);
        this.booted = true;
      } catch (e) {
        this.bootError = e.message || '加载失败';
      } finally {
        this.booting = false;
      }
    },
    async refreshProjects() {
      this.projects = await api.get('/projects');
    },
    async selectProject(id) {
      if (!id) return;
      // 写作台有未落盘内容时先保存
      if (this.flushHook) {
        try {
          await this.flushHook();
        } catch (e) {
          /* 保存失败不阻塞切换，错误已在写作台提示 */
        }
      }
      this.loading = true;
      try {
        const base = `/projects/${id}`;
        const [project, chapters, characters, settings, timeline, foreshadow, library, memory] = await Promise.all([
          api.get(base),
          api.get(`${base}/chapters`),
          api.get(`${base}/characters`),
          api.get(`${base}/settings`),
          api.get(`${base}/timeline`),
          api.get(`${base}/foreshadow`),
          api.get(`${base}/library`),
          api.get(`${base}/memory`),
        ]);
        this.currentId = id;
        localStorage.setItem('wb_project_id', id);
        this.project = project;
        this.chapters = chapters;
        this.characters = characters;
        this.settings = settings;
        this.timeline = timeline;
        this.foreshadow = foreshadow;
        this.library = library;
        this.memory = memory;
        const prevActive = chapters.find((c) => c.id === this.activeChapterId);
        this.activeChapterId = prevActive ? prevActive.id : chapters[0] ? chapters[0].id : null;
        const prevCtx = chapters.find((c) => c.id === this.ctx.chapterId);
        this.ctx.chapterId = prevCtx ? prevCtx.id : this.activeChapterId;
        this.saveLabel = '已自动保存';
      } finally {
        this.loading = false;
      }
    },
    async reload(col) {
      this[col] = await api.get(`/projects/${this.currentId}/${col}`);
    },

    /* ---------------- 写作台：新建章节 ---------------- */
    async createChapter() {
      const c = await api.post(`/projects/${this.currentId}/chapters`, { title: '新章节' });
      this.chapters.push(c);
      this.activeChapterId = c.id;
      this.ctx.chapterId = c.id;
      this.saveLabel = '已自动保存';
      return c;
    },

    /* ---------------- 实体 CRUD（人物 / 设定 / 时间线 / 伏笔 / 资料 / 记忆 / 章节设置） ---------------- */
    async saveEntity(type, payload) {
      const col = SCHEMAS[type].collection;
      const base = `/projects/${this.currentId}/${col}`;
      const id = this.modal.item && this.modal.item.id;
      const keepActive = this.activeChapterId;
      if (id) await api.patch(`${base}/${id}`, payload);
      else await api.post(base, payload);
      await this.reload(col);
      if (col === 'chapters') {
        if (!keepActive || !this.chapters.some((c) => c.id === keepActive)) {
          this.activeChapterId = this.chapters.length ? this.chapters[this.chapters.length - 1].id : null;
        }
        if (!this.ctx.chapterId || !this.chapters.some((c) => c.id === this.ctx.chapterId)) {
          this.ctx.chapterId = this.activeChapterId;
        }
      }
      this.closeModal();
      this.toast(id ? '已更新' : '已保存');
    },
    async removeEntity(col, id) {
      const item = (this[col] || []).find((x) => x.id === id);
      const label = (item && (item.name || item.title)) || '该记录';
      if (!window.confirm(`确定删除「${label}」吗？此操作不可恢复。`)) return false;
      try {
        await api.del(`/projects/${this.currentId}/${col}/${id}`);
        if (col === 'chapters') {
          if (this.activeChapterId === id) this.activeChapterId = null;
          if (this.ctx.chapterId === id) this.ctx.chapterId = null;
        }
        await this.reload(col);
        if (col === 'chapters') {
          const has = (cid) => this.chapters.some((c) => c.id === cid);
          if (!has(this.activeChapterId)) this.activeChapterId = this.chapters[0] ? this.chapters[0].id : null;
          if (!has(this.ctx.chapterId)) this.ctx.chapterId = this.activeChapterId;
          // 删除章节后，时间线 / 伏笔里的引用会被服务端清空，重新拉取保持一致
          await Promise.all([this.reload('timeline'), this.reload('foreshadow')]);
        }
        this.toast('已删除');
        return true;
      } catch (e) {
        this.toast('删除失败：' + e.message, 'err');
        return false;
      }
    },

    /* ---------------- 作品级操作 ---------------- */
    async createProject(payload) {
      const p = await api.post('/projects', payload);
      await this.refreshProjects();
      await this.selectProject(p.id);
      this.closeModal();
      this.toast(`已创建作品《${p.title}》`);
      return p;
    },
    async updateProjectMeta(patch) {
      const p = await api.patch(`/projects/${this.currentId}`, patch);
      this.project = p;
      await this.refreshProjects();
      this.toast('作品信息已保存');
      return p;
    },
    async deleteProject(id) {
      const p = this.projects.find((x) => x.id === id);
      if (!window.confirm(`确定删除作品《${p ? p.title : ''}》及其全部章节、人物、设定、记忆吗？此操作不可恢复。`)) return false;
      try {
        await api.del(`/projects/${id}`);
        await this.refreshProjects();
        if (this.currentId === id) {
          if (this.projects.length) {
            await this.selectProject(this.projects[0].id);
          } else {
            this.currentId = null;
            this.project = null;
            this.chapters = [];
            this.characters = [];
            this.settings = [];
            this.timeline = [];
            this.foreshadow = [];
            this.library = [];
            this.memory = [];
            this.activeChapterId = null;
            localStorage.removeItem('wb_project_id');
          }
        }
        this.toast('作品已删除');
        return true;
      } catch (e) {
        this.toast('删除失败：' + e.message, 'err');
        return false;
      }
    },
    async resetProject() {
      if (!window.confirm('重置为示例数据？当前作品的所有内容将被示例数据覆盖（建议先导出 JSON 备份）。')) return false;
      try {
        const p = await api.post(`/projects/${this.currentId}/reset`);
        await this.refreshProjects();
        await this.selectProject(p.id);
        this.toast('已重置为示例数据');
        return true;
      } catch (e) {
        this.toast('重置失败：' + e.message, 'err');
        return false;
      }
    },
    async clearProject() {
      if (!window.confirm('清空当前作品的全部内容？章节、人物、设定、记忆都会被删除，且不可恢复。')) return false;
      try {
        await api.post(`/projects/${this.currentId}/clear`);
        await this.refreshProjects();
        await this.selectProject(this.currentId);
        this.toast('已清空，开始你的新故事吧');
        return true;
      } catch (e) {
        this.toast('清空失败：' + e.message, 'err');
        return false;
      }
    },
    async importProject(text) {
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new Error('文件不是合法的 JSON');
      }
      const p = await api.post('/projects/import', data);
      await this.refreshProjects();
      await this.selectProject(p.id);
      this.toast(`已导入《${p.title}》`);
      return p;
    },
  },
});
