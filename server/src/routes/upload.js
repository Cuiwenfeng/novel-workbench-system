import { Router } from 'express';
import multer from 'multer';
import mammoth from 'mammoth';
import iconv from 'iconv-lite';
import path from 'node:path';
import { LibraryItem } from '../models.js';
import { asyncH, HttpError } from '../utils.js';

const router = Router({ mergeParams: true });

// 资料库分类（与 models.js / 前端 schemas.js 保持一致）
const LIBRARY_CATS = ['大纲', '设定', '素材', '史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '其他'];
const ALLOWED_EXT = ['.txt', '.md', '.markdown', '.json', '.csv', '.docx'];
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB / 文件
const MAX_FILES = 10;
const MAX_EXCERPT = 200000; // 单条资料最多保存 20 万字

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES },
});

// multer(busboy) 默认按 latin1 解析 multipart 文件名：兼容「已正确解码的中文」与「latin1 乱码」两种情况
function fixName(raw) {
  const name = String(raw || 'file');
  if (/[^\x00-\xFF]/.test(name)) return name;
  const u = Buffer.from(name, 'latin1').toString('utf8');
  return u.includes('\uFFFD') ? name : u;
}

// 中文文本常见 UTF-8 / GBK(GB18030)：先按 UTF-8 解，替换符偏多则回退 GB18030
function decodeText(buf) {
  let s = buf.toString('utf8');
  const bad = (s.match(/\uFFFD/g) || []).length;
  if (bad > 3 && bad / Math.max(1, s.length) > 0.003) {
    const g = iconv.decode(buf, 'gb18030');
    if ((g.match(/\uFFFD/g) || []).length < bad) s = g;
  }
  return s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function acceptFiles(req, res, next) {
  upload.array('files', MAX_FILES)(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return next(new HttpError(413, `单个文件不能超过 ${Math.round(MAX_FILE_SIZE / 1024 / 1024)}MB`));
    }
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      return next(new HttpError(400, `一次最多上传 ${MAX_FILES} 个文件，字段名应为 files`));
    }
    return next(new HttpError(400, '上传解析失败：' + (err.message || '未知错误')));
  });
}

/* ------------------------------------------------------------------
 * POST /api/projects/:pid/library/upload
 * multipart/form-data：
 *   files   ：一个或多个文件（.txt / .md / .markdown / .json / .csv / .docx）
 *   category：归入分类（可选，默认「其他」），如：大纲 / 设定 / 素材 / 史实·XX / 其他
 * 返回：{ ok, count, created: [LibraryItem...], errors: [string] }
 * 说明：.json 若为对象数组 [{title, excerpt|content, source?, category?, tags?, note?}] 会批量导入为多条资料
 * ------------------------------------------------------------------ */
router.post(
  '/library/upload',
  acceptFiles,
  asyncH(async (req, res) => {
    const files = req.files || [];
    if (!files.length) throw new HttpError(400, '没有收到文件（请使用 multipart/form-data，字段名 files）');
    const pid = req.project._id;
    const category = LIBRARY_CATS.includes(req.body.category) ? req.body.category : '其他';

    const created = [];
    const errors = [];

    for (const f of files) {
      const name = fixName(f.originalname);
      const ext = path.extname(name).toLowerCase();
      if (!ALLOWED_EXT.includes(ext)) {
        errors.push(`${name}：不支持的文件类型（支持 ${ALLOWED_EXT.join(' / ')}）`);
        continue;
      }
      try {
        let text = '';
        if (ext === '.docx') {
          const result = await mammoth.extractRawText({ buffer: f.buffer });
          text = String(result.value || '').replace(/\r\n/g, '\n').trim();
        } else {
          text = decodeText(f.buffer);
        }
        if (!text) {
          errors.push(`${name}：文件内容为空或无法提取文本`);
          continue;
        }

        // .json 数组 → 批量导入为多条资料
        if (ext === '.json') {
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch (e) {
            parsed = null;
          }
          if (Array.isArray(parsed) && parsed.length) {
            const batch = [];
            for (const it of parsed) {
              if (!it || typeof it !== 'object') continue;
              const title = String(it.title || it.name || '').trim();
              const excerpt = String(it.excerpt || it.content || it.text || '').trim().slice(0, MAX_EXCERPT);
              if (!title || !excerpt) continue;
              batch.push({
                projectId: pid,
                title: title.slice(0, 200),
                category: LIBRARY_CATS.includes(it.category) ? it.category : category,
                source: String(it.source || name),
                url: String(it.url || ''),
                tags: String(it.tags || '上传文件'),
                excerpt,
                note: String(it.note || ''),
              });
            }
            if (batch.length) {
              const docs = await LibraryItem.insertMany(batch);
              docs.forEach((d) => created.push(d.toJSON()));
              continue;
            }
          }
        }

        // 普通文本文件 → 一条资料
        const truncated = text.length > MAX_EXCERPT;
        const baseName = name.replace(/\.[^.]+$/, '').trim() || name;
        const doc = await LibraryItem.create({
          projectId: pid,
          title: baseName.slice(0, 120),
          category,
          source: name,
          url: '',
          tags: '上传文件',
          excerpt: truncated ? text.slice(0, MAX_EXCERPT) : text,
          note: `由文件上传导入（${name}，共 ${text.length} 字${truncated ? '，已截断至 ' + MAX_EXCERPT + ' 字' : ''}）`,
        });
        created.push(doc.toJSON());
      } catch (e) {
        errors.push(`${name}：解析失败（${e.message}）`);
      }
    }

    if (!created.length) {
      throw new HttpError(400, errors.length ? errors.join('；') : '未能导入任何资料');
    }
    res.status(201).json({ ok: true, count: created.length, created, errors });
  })
);

export default router;
