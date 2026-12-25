import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import projectsRouter from './routes/projects.js';
import entitiesRouter from './routes/entities.js';
import contextRouter from './routes/context.js';
import exportRouter from './routes/export.js';
import uploadRouter from './routes/upload.js';
import auditRouter from './routes/audit.js';
import { aiPublicRouter, aiProjectRouter } from './routes/ai.js';
import { loadProject } from './middleware.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDist = path.resolve(__dirname, '../../client/dist');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '12mb' }));

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
      dbName: mongoose.connection.name || '',
      dbHost: mongoose.connection.host || '',
      time: new Date().toISOString(),
    });
  });

  // 作品集合（列表、新建、导入、元信息、统计、重置/清空）
  app.use('/api/projects', projectsRouter);
  // 作品子资源（章节 + 各类资料/记忆实体的 CRUD）
  app.use('/api/projects/:pid', loadProject, entitiesRouter);
  // 上下文包生成
  app.use('/api/projects/:pid', loadProject, contextRouter);
  // 导出 JSON / Markdown / 记忆同步文件
  app.use('/api/projects/:pid', loadProject, exportRouter);
  // 资料库文件上传（multipart：txt / md / json / csv / docx → 解析为资料条目）
  app.use('/api/projects/:pid', loadProject, uploadRouter);
  // 全书健康体检（零 token：字数/硬校验/伏笔雷达/人物失踪/跨章算术冲突）
  app.use('/api/projects/:pid', loadProject, auditRouter);
  // AI 辅助（DeepSeek）：公共接口 /api/ai/* 与项目级接口 /api/projects/:pid/ai/*
  app.use('/api/ai', aiPublicRouter);
  app.use('/api/projects/:pid', loadProject, aiProjectRouter);

  app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

  // 生产模式：托管前端构建产物（client/dist），支持前端路由 history fallback
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  } else {
    app.get('/', (req, res) => {
      res
        .type('text/plain; charset=utf-8')
        .send('墨海小说工作台 API 运行中。前端尚未构建：请先在 client 目录执行 npm run build，或用 npm run dev 启动前端开发服务器。');
    });
  }

  app.use((req, res) => res.status(404).json({ error: '资源不存在' }));

  // 统一错误处理
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.name === 'ValidationError') {
      const msg = Object.values(err.errors || {})
        .map((e) => e.message)
        .join('；');
      return res.status(400).json({ error: '校验失败：' + (msg || err.message) });
    }
    if (err.name === 'CastError') return res.status(400).json({ error: 'ID 格式不正确' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: '请求体不是合法的 JSON' });
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[server error]', err);
    res.status(500).json({ error: err.message || '服务器内部错误' });
  });

  return app;
}
