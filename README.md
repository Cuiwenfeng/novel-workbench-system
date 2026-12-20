# 墨海 · 小说写作工作台（Vue 3 + Vite + Node.js + MongoDB）

把「单文件 HTML 版工作台」升级成的真实前后端系统：**Vue 3 + Vite + Pinia + Vue Router** 前端，**Node.js（Express）+ Mongoose** 后端，**MongoDB** 持久化，支持多作品、真实数据库读写、服务端生成上下文包与导出。

> 规划来源：`../novel-workbench/`（单文件版，保留作为参考；两边导出的 JSON 互相兼容）

---

## 技术栈与目录

```
novel-workbench-system/
├── package.json              # 根脚本：install:all / dev / build / start / seed
├── server/                   # 后端：Express + Mongoose（ESM）
│   ├── .env                  # PORT / MONGODB_URI / AUTO_SEED
│   └── src/
│       ├── index.js          # 启动入口（首启自动 seed 示例作品）
│       ├── app.js            # Express 应用（API + 托管 client/dist + 错误处理）
│       ├── db.js             # MongoDB 连接
│       ├── models.js         # 8 个 Mongoose 模型
│       ├── seed.js           # 示例数据《晚明金融海商》
│       ├── middleware.js     # loadProject（:pid → req.project）
│       ├── services/
│       │   ├── data.js       # 一次性加载作品全部数据
│       │   ├── context.js    # 上下文包 / 全书 Markdown / 记忆同步 Markdown 拼装
│       │   └── ai.js         # DeepSeek chat/completions 封装（Key 只在后端）
│       └── routes/
│           ├── projects.js   # 作品 CRUD、overview、reset/clear、导入
│           ├── entities.js   # 章节 + 通用实体 CRUD 工厂
│           ├── context.js    # GET /context
│           ├── export.js     # 导出 JSON / Markdown / 记忆同步文件
│           ├── upload.js     # 资料库文件上传（txt/md/json/csv/docx → 资料条目）
│           └── ai.js         # AI 辅助（状态/通用对话/按上下文包写作/提炼摘要）
└── client/                   # 前端：Vue 3 + Vite + Pinia + Vue Router
    ├── vite.config.js        # /api 代理到 127.0.0.1:3001
    └── src/
        ├── App.vue / router.js / store.js / api.js / schemas.js / styles.css / utils.js
        ├── components/       # AppSidebar / AppTopbar / EntityModal / ToastHost
        └── views/            # 11 个视图（总览 / 写作台 / 大纲（OutlineView） / 人物库 / 世界观 / 时间线 /
                              #   伏笔台 / 资料库 / 记忆库 / 上下文包 / 数据与设置）
```

## 快速开始

前置：**Node.js 18+**，**MongoDB 已启动**（默认 `mongodb://127.0.0.1:27017/novel_workbench`）。

```bash
# 1. 安装依赖（根 + server + client）
cd novel-workbench-system
npm run install:all

# 2. 生产模式（推荐，单端口）：构建前端 → 启动后端（同时托管前端静态文件）
npm run build
npm start
# → 打开 http://127.0.0.1:3001

# 或者开发模式（前后端热更新）：
npm install          # 根目录的 concurrently
npm run dev          # 后端 :3001 + 前端 :5173（/api 走 Vite 代理）
```

首次启动时若数据库里没有作品且 `AUTO_SEED=true`，会自动写入示例作品《晚明金融海商 · 第一卷 鲸波起东南》（3 章 / 6 人物 / 8 设定 / 4 时间线 / 3 伏笔 / 6 资料 / 5 记忆）。
> 当前 `server/.env` 已设为 `AUTO_SEED=false`：数据库已清空，启动后是干净的空库，首页会引导「＋ 新建作品」；之后不会再自动写入示例。想恢复示例可在「数据与设置 → 重置为示例数据」或 `npm run seed`。

### 配置（`server/.env`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3001` | 后端端口（生产模式也是前端访问端口） |
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/novel_workbench` | MongoDB 连接串 |
| `AUTO_SEED` | `true` | 空库时是否自动写入示例作品；清空数据、用自己的大纲写作时设为 `false`（当前 .env 已是 `false`） |
| `DEEPSEEK_API_KEY` | （已配置，仅存 server/.env） | DeepSeek API Key，只在后端使用，不会下发到浏览器 |
| `DEEPSEEK_MODEL` | `deepseek-chat` | DeepSeek 模型名（`deepseek-chat` / `deepseek-reasoner`） |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | DeepSeek 接口地址（可替换为兼容网关） |

### 常用脚本

| 命令 | 作用 |
|---|---|
| `npm run install:all` | 安装 server + client 依赖 |
| `npm run build` | `vite build` 生成 `client/dist` |
| `npm start` | 启动后端（生产模式，托管 `client/dist`） |
| `npm run dev` | 同时启动后端 `--watch` 与前端 Vite |
| `npm run seed` | 重建示例作品（`-- --reset` 先清空全部作品数据） |
| `npm run migrate -- --to "<目标URI>"` | 把 8 个集合全量迁到目标 MongoDB（如 Atlas 云端）；`--from` 可反向回灌；`--check` 只比对数量 |

## 云端共享：办公室 + 家里共用同一份数据（MongoDB Atlas）

> **当前状态（2026-12-18）**：已启用 MongoDB Atlas 云库（集群 `novel`，主机 `novel.8lzxpih.mongodb.net`，库 `novel_workbench`），`server/.env` 已指向 Atlas；本机 `novel_workbench` 本地库已删除（迁移前已做 8 集合文档 `_id` 指纹逐一比对）。本地 MongoDB 不再需要，只在做本地备份副本时才用。

本机 MongoDB 只在当前电脑上；两边要共用数据，用免费的云端 MongoDB（**MongoDB Atlas M0**，512MB 足够本系统）最省事：**办公室和家里都连同一朵云库 → 数据实时共享**。

### 一次性准备（约 10 分钟）

1. **注册 Atlas**：打开 https://www.mongodb.com/cloud/atlas/register ，邮箱注册 → 新建一个 **Free（M0）** 集群，Region 选近的（Singapore / Hong Kong / Tokyo）。
2. **建数据库用户**：Database Access → Add New Database User → 用户/密码（密码只用字母数字，避免 `@ : / ? #`）→ 角色 Read and write to any database。
3. **放行网络**：Network Access → Add IP Address → 填当前出口 IP；嫌麻烦选 `0.0.0.0/0`（允许任意 IP，密码要够强）。
4. **拿连接串**：集群页 Connect → Drivers → Node.js → 复制 `mongodb+srv://用户:密码@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority`，**在 `.net/` 后补上库名 `novel_workbench`**：
   `mongodb+srv://用户:密码@cluster0.xxxxx.mongodb.net/novel_workbench?retryWrites=true&w=majority`

### 把本机数据搬上云端（一条命令）

```bash
cd novel-workbench-system/server
node src/migrate.js --to "mongodb+srv://用户:密码@cluster0.xxxxx.mongodb.net/novel_workbench?retryWrites=true&w=majority"
# 或者根目录：npm run migrate -- --to "mongodb+srv://..."
```
- 8 个集合全量覆盖写入（保留原 `_id` / `createdAt` / `updatedAt`），**源库（本机）不动**，逐集合显示条数与 ✔
- 只比对两边数量：`node src/migrate.js --to "<连接串>" --check`
- 反向（云端回灌本机）：`node src/migrate.js --from "<Atlas连接串>" --to "mongodb://127.0.0.1:27017/novel_workbench"`

### 切到云端 & 家里电脑

1. 办公电脑：把 `server/.env` 的 `MONGODB_URI=` 改成 Atlas 连接串，重启 `npm start`。
2. 家里电脑：装 Node.js 18+ → 解压便携包（或拷项目，去掉 `node_modules`）→ `npm run install:all` → 放入同一个 `server/.env`（MONGODB_URI 指向同一 Atlas）→ `npm start` → 打开 http://127.0.0.1:3001。
3. 之后两边读写同一份数据（本机 MongoDB 可以不再启动）。

### 不想一直连云库？手动同步两条命令

- 办公室写完推上去：`node src/migrate.js --to "<Atlas连接串>"`
- 回家拉回本地：`node src/migrate.js --from "<Atlas连接串>" --to "mongodb://127.0.0.1:27017/novel_workbench"`
- 注意：**手动同步是整库覆盖**，不要两边同时写，否则后覆盖的前一份会丢；要同时用就让两边都直连 Atlas。

### 其它方案（备选）

- **自己的云服务器**：一台 2 核 2G VPS 装 MongoDB + Node，把整个系统部署上去，家里/公司/手机浏览器直接访问同一网址（最彻底，需服务器与域名）。
- **内网穿透**：frp / Cloudflare Tunnel 把办公电脑 3001 暴露出去（要求电脑常开；不要直接把 27017 暴露公网，必要时给 Mongo 开 auth）。
- **偶尔一用**：数据与设置 → 导出 JSON → 家里导入（会新建一部作品）。

## 数据模型（MongoDB）

| 集合 | 说明 | 关键字段 |
|---|---|---|
| `projects` | 作品（多作品，数据隔离） | `title, volume, era, logline, targetWords, dailyGoal, dailyLog{date:字数}, isSample` |
| `chapters` | 章节 | `projectId, title, status(草稿/修订/定稿), order, content, summary, wordCount` |
| `characters` | 人物卡 | `name, alias, role, camp, status(在场/离场/死亡), age, appearance, personality, relations, firstChapter, tags, notes` |
| `settings` | 世界观设定 | `category(地理/金融/海商/朝廷/风俗/器物/其他), title, content, tags, source` |
| `timelines` | 时间线事件（史实背景 + 故事线） | `date, title, place, characters, chapterId, content, source(史实/正文/摘要/手动), sourceHash`（`sourceHash` 是正文/摘要的指纹，内容未变则跳过 AI 提取） |
| `foreshadows` | 伏笔 | `title, status(未回收/已回收/弃用), plantedChapter, payoffChapter, content, notes` |
| `libraryitems` | 资料库（含文件上传导入） | `title, category(大纲/设定/素材/史实·海战/史实·人物/史实·制度/史实·金融/考据·勋贵/其他), source, url, tags, excerpt, note` |
| `memories` | 长期记忆 | `type(章节摘要/世界状态/角色状态/剧情决策/写作约定), date, title, content, tags` |

服务端规则：
- 章节 `PATCH` 带 `content` 时，服务端重算 `wordCount`，并把字数差值累加到 `project.dailyLog[今天]`（当日码字的权威来源）。
- 删除章节时自动清理 `timelines.chapterId`、`foreshadows.plantedChapter / payoffChapter` 的引用。
- 所有实体按 `projectId` 隔离；对 `:pid` 的请求先经过 `loadProject`（不存在返回 404）。

## REST API 一览

前缀 `/api`，JSON 进出，错误统一 `{ "error": "..." }`（校验失败 / 非法 ID 返回 400，不存在返回 404）。

**作品**
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查（含 db 状态） |
| GET | `/projects` | 作品列表（带 stats：章节数 / 总字数 / 定稿数 / 人物 / 未回收伏笔 / 记忆） |
| POST | `/projects` | 新建作品 `{title, volume?, era?, logline?, targetWords?, dailyGoal?, withSample?}` |
| POST | `/projects/import` | 导入 JSON（兼容单文件工作台备份；重映射章节引用，创建为新作品） |
| GET | `/projects/:pid` | 作品详情 |
| PATCH | `/projects/:pid` | 更新作品信息（书名 / 卷名 / 时代 / 梗概 / 目标字数 / 每日目标） |
| DELETE | `/projects/:pid` | 删除作品及其全部数据 |
| GET | `/projects/:pid/overview` | 总览统计（总字数、今日码字、各类计数、dailyLog） |
| POST | `/projects/:pid/reset` | 重置为示例数据 |
| POST | `/projects/:pid/clear` | 清空作品全部内容（保留作品壳） |

**章节**（带字数统计与每日码字累计）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/projects/:pid/chapters` | 列表（按 order 升序） |
| POST | `/projects/:pid/chapters` | 新建 `{title, status?, summary?}`，自动排 order |
| PATCH | `/projects/:pid/chapters/:id` | 更新 `{title?, status?, summary?, content?, order?}` → 返回 `{item, dailyLog}` |
| DELETE | `/projects/:pid/chapters/:id` | 删除并清理时间线 / 伏笔引用（`source=正文/摘要` 的故事事件随章节保留为「未关联章节」时可用「从正文同步」重建；手动事件不受影响） |

**通用实体**（`characters` / `settings` / `timeline` / `foreshadow` / `library` / `memory`）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/projects/:pid/{col}` | 列表（memory 按 date 倒序，其余按创建顺序） |
| GET | `/projects/:pid/{col}/:id` | 详情 |
| POST | `/projects/:pid/{col}` | 新建（Mongoose schema 校验必填与枚举） |
| PATCH | `/projects/:pid/{col}/:id` | 局部更新（白名单字段） |
| DELETE | `/projects/:pid/{col}/:id` | 删除 |

**资料库文件上传**
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/projects/:pid/library/upload` | `multipart/form-data`：`files`（一个或多个，≤ 10 个、单个 ≤ 10MB）+ `category`（可选，默认 `其他`，非法值回退 `其他`）。支持 `.txt / .md / .markdown / .json / .csv / .docx`：文本自动识别 UTF-8 / GBK（GB18030），docx 用 mammoth 提取纯文本；每个文件生成一条资料（`title`=文件名去扩展名、`source`=原文件名、`tags=上传文件`、`note` 记录字数）。`.json` 若为对象数组 `[{title, excerpt|content, category?, source?, url?, tags?, note?}]` 则批量导入为多条（条目自带合法 `category` 优先，否则用上传分类）。返回 `{ ok, count, created, errors }`；部分文件失败时 `created` 正常返回、`errors` 给出原因；全部失败返回 400。 |

**AI 辅助（DeepSeek）**
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ai/status` | `{configured, model, baseUrl, keyHint}`（Key 脱敏，仅 `sk-aa…0f2f` 形式） |
| POST | `/api/ai/chat` | 通用对话代理：`{messages}` 或 `{system, prompt}` + `temperature` / `max_tokens` / `json`；用于弹窗「AI 补全空字段」与连接测试 |
| POST | `/projects/:pid/ai/write` | 按上下文包写作：`{chapterId, task, instruction?, targetWords?, mods?, withLibrary?}`；`task` ∈ `continue`（续写）/ `fromSummary`（按本章摘要写初稿）/ `polish`（润色全文）/ `check`（一致性检查报告）/ `free`（自由指令）。服务端自动拼装：system = 角色 + 写作约定 + 上下文包；返回 `{content, usage, model, task, chapterId, contextWords}` |
| POST | `/projects/:pid/ai/summary` | 用章节正文提炼 100—200 字「本章摘要」写回记忆：`{chapterId}` → `{summary, usage, model}`；无正文返回 400 |
| POST | `/projects/:pid/timeline/sync` | **故事时间线同步（跟着正文走）**：body `{chapterId?}`（不传 = 全书所有有正文或摘要的章节，并发 3）。规则：有正文用正文（`source=正文`），无正文用本章摘要占位（`source=摘要`）；每章旧故事事件先删后插；内容 hash 未变则跳过（不重复花 token）；返回 `{chaptersTotal, chaptersSynced, chaptersSkipped, chaptersEmpty, created, events, errors, usage}` |
| POST | `/projects/:pid/ai/library-enrich` | **资料库「根据简介完善（查史实）」**：body `{title, brief?, category?}`。流程：用标题（+简介）检索**中文维基百科**条目摘要（`zh.wikipedia.org` action API，带 `variant=zh-cn`、900ms 节流、失败退避重试、10 分钟缓存）→ 再取项目资料库/总纲/世界观里与关键词相关的片段 → DeepSeek 只依据这些参考资料与公认史实输出 JSON：`{title, category, source, tags, excerpt(220—420 字，列史实要点并标「据参考1」「（待核）」), note, url}`。返回 `{fields, refs(维基条目标题+链接), localRefs, usage, model}`；检索不到外部资料时降级为「据公认史实整理（未检索到外部资料，请核对）」。 |

**上下文包与导出**
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/projects/:pid/context?chapterId=&mods=meta,memCore,memSummaries,chars,settings,foreshadow,timeline,library,chapterSummary,chapterBody` | 服务端拼装上下文包，返回 `{text, wordCount, tokens, chapterId, mods}`；不传 `mods` 用默认模块 |
| GET | `/projects/:pid/export/json` | 下载 JSON 备份（`{meta, chapters, characters, ...}`，兼容旧版） |
| GET | `/projects/:pid/export/markdown` | 下载全书 Markdown |
| GET | `/projects/:pid/export/memory` | 下载记忆同步文件（可作为 `novel-workbench/MEMORY.md` 供 WorkBuddy 长期记忆读取） |

## 功能模块（前端 10 个视图）

| 路由 | 视图 | 要点 |
|---|---|---|
| `/` | 总览 | 今日码字、每日目标、本卷进度、统计卡、章节列表、未回收伏笔、最近记忆 |
| `/writing` | 写作台 | 章节目录 + 正文编辑器 + 本章摘要；**500ms 防抖 + 串行队列**自动 PATCH 到后端（输入再快也不乱序、不丢字）；⌘/Ctrl+S 立即保存；切章节 / 切作品 / 离开路由前强制落盘；专注模式；章节设置弹窗（含删除本章）；**「✦ AI 助手」面板**：续写 / 按本章摘要写初稿 / 润色全文 / 一致性检查 / 自由指令（带「附带资料库总纲」开关），结果可改，支持「追加到正文末尾 / 用它替换正文 / 复制 / 重新生成」；摘要框「**✦ AI 提炼摘要**」按钮用正文生成摘要；**「⟳ 时间线」**按钮用 AI 同步本章故事时间线；章节状态改为「**定稿**」时自动同步一次时间线 |
| `/outline` | 大纲（可视图） | 把资料库分类「大纲」的资料自动解析成可视化页面：封面头（书名/年代/版本/体量/结构 + 统计：9 编 · 33 节 · 6 卷 · 30 章 · 字数）；**六卷总览**卷卡（卷名/年代/一句话/空间，点开看 5.x 的分卷细节：核心矛盾、阶段划分、关键场景、失败与代价、卷末状态）；**首卷 30 章**按 4 个节奏分组（绝境十日/安葬与启程/海上初淬/第一笔生意）排成章节卡，点卡看该章细纲（功能/情节/人情锚点/痛点/爽点/钩子），显示系统内该章字数与状态，可一键「去写作台写这一章」；**总纲全文按编浏览**（9 编折叠面板，默认展开第一编，可全部展开/折叠，附节标题 chips 预览）；**其他大纲资料**（如「每卷赢了但输了：代价设计」）可展开全文；**「✎ 编辑大纲原文」** 全屏编辑器，保存后自动重新解析（PATCH `/library/:id` 的 excerpt）。解析器 `client/src/outlineParser.js`（纯函数：第X编 / X.Y 节 / 5.x 卷标题（年份）/ 第N章 + 功能/情节/钩子 字段 / 6.1 三十章分组） |
| `/characters` | 人物库 | 搜索 / 状态筛选 / 卡片；只有「在场」人物进入上下文包 |
| `/world` | 世界观 | 分类筛选（地理 / 金融 / 海商 / 朝廷 / 风俗 / 器物 / 其他） |
| `/timeline` | 时间线 | 分两个区块：**「故事线 · 跟着正文走」**（按章节分组：章节头可点击直达写作台该章；事件卡显示 时间 / 地点 / 人物 chip / 来源徽章「正文提取 · 据摘要」/ 关联章节；每章 1—4 条）与 **「史实背景」**（总纲史实年表 + 手动事件）；筛选（全部 / 故事线 / 史实背景）、搜索、统计；按钮「**✦ 从正文同步时间线**」批量让 AI 从每章正文（无正文用摘要）提取事件写入时间线（hash 未变自动跳过） |
| `/foreshadow` | 伏笔台 | 埋设 / 回收章节、状态筛选；侧栏徽标显示未回收数量 |
| `/library` | 资料库 | 分类筛选（大纲 / 设定 / 素材 / 史实·XX / 考据·勋贵 / 其他）；**「⇧ 上传文件」按钮**：弹窗选分类 + 多选文件 → 上传解析 → 自动刷新卡片；「新建 / 编辑资料」弹窗右上角**「✦ 根据简介完善（查史实）」**：填一个标题或一段简介，AI 检索中文维基百科 + 项目资料库，把分类、来源、标签、内容摘录（带「据参考 / 待核」标注）、作者备注、链接一次补全，可再改后保存；卡片「查看 / 编辑」可看全文；上传条目可在上下文包「资料库」模块注入 AI |
| `/memory` | 记忆库 | 章节摘要 / 世界状态 / 角色状态 / 剧情决策 / 写作约定 |
| `/context` | 上下文包 | 选章节 + 10 个模块开关（新增「**故事时间线**」，默认开：由正文 / 摘要提取的剧情事件，按章节排列）→ 实时请求后端生成预览 → 一键复制（带 token 估算）；「**✦ 让 AI 试写本章**」用当前勾选的模块让 DeepSeek 按摘要试写约 800 字开篇，结果可复制 |
| `/vault` | 数据与设置 | 作品信息表单、导出 / 导入 JSON、导出全书 Markdown、导出记忆同步文件、重置示例 / 清空 / 删除作品；**AI 助手（DeepSeek）面板**：模型与 Key 脱敏状态、「测试连接」 |

其他：
- 侧栏顶部可切换 / 新建多部作品（`＋`），每部作品数据隔离。
- 所有列表搜索在前端即时过滤；所有新建 / 编辑共用 `EntityModal` 动态表单（`src/schemas.js` 字段定义与后端模型一一对应）。
- 导入 JSON 会创建为新作品并重映射章节引用，不会覆盖现有数据。
- AI 辅助的所有入口：写作台「✦ AI 助手」与「✦ AI 提炼摘要」、上下文包「✦ 让 AI 试写本章」、人物 / 世界观 / 伏笔 / 时间线 / 记忆弹窗的「✦ AI 补全空字段」（只填空白字段、不覆盖已有内容）、**资料库弹窗的「✦ 根据简介完善（查史实）」**（检索中文维基百科 + 项目资料库，按真实史料补全整条资料）、数据与设置「测试连接」。Key 只在后端 `.env`，前端不直连 DeepSeek（统一走后端代理，避免泄露 Key）。

## 已验证

- 后端 API 冒烟测试 65 项全部通过（CRUD、校验、枚举、分页外排序、字数与 dailyLog、引用清理、上下文包模块开关与动态编号、三种导出、导入重映射、重置 / 清空、404 / 400）。
- 真实浏览器端到端测试 60 项全部通过（puppeteer + 本机 Chrome，对 `http://127.0.0.1:3001`）：写作台键入 → 1.6s 内落库 → 刷新仍在；新建 / 重命名 / 删除章节；人物新建编辑删除筛选；上下文包开关实时重算；记忆新建自动日期；多作品新建 / 隔离 / 删除；重置示例恢复 420 字基线。
- 生产构建通过（Vite 6，按视图代码分割）；SPA history 路由 fallback 正常。
- 资料库上传：API 测试 24 项全过（txt / md / GBK 编码中文 / docx / json 数组 / 不支持类型 / 空文件 / 混合批量 / 无文件 / 不存在作品 / 分类兜底 / 上下文注入 / 手动新建仍可用）；puppeteer E2E 20 项全过（空库引导 → 新建空作品 → 资料库空状态 → 上传弹窗选 3 个文件 → 上传解析 → 4 张卡片 + 查看全文 → 上下文包含上传大纲 → 清理回空库）。
- 故事时间线：接口测试 15 项全过（hash 未变跳过、正文写入→`source=正文`→清空正文→回退`source=摘要`、全书 30 章批量同步 8.9 秒/52 条/15,370 tokens、每章至少 1 条、事件都关联有效章节、上下文注入与关闭模块、二次批量全跳过）；puppeteer E2E 25 项全过（30 章分组 + 59 条故事卡 + 21 条史实卡、筛选、搜索、点章节头跳转写作台、⟳ 时间线按钮、改摘要→重同步新 hash→恢复摘要→回到原 hash、定稿自动同步 toast、上下文含故事时间线）；当前库中故事线 58 条（30 章全覆盖，来源均为「据摘要」，等正文写好后同步会升级为「正文提取」）。
- AI 辅助（真实调用 DeepSeek）：接口测试 12 项（状态、续写、润色、摘要、检查、按摘要写初稿、JSON 补全、各类 400/404）；puppeteer E2E 18 项全过（写作台 AI 面板默认任务、一致性检查报告 657 字、续写 441 字落库并恢复、人物弹窗 AI 补全空字段后取消不保存、上下文包 AI 试写 1138 字、Vault 测试连接、数据未污染、无 console 报错）。默认上下文 10,577 字（约 8,500 tokens 输入）。
- 资料库「根据简介完善（查史实）」：接口测试 22 项全过（月港 / 郑芝龙 / 一条鞭法 / 荷兰东印度公司 检索到中文维基真实条目并产出带「据参考1」标注的史实要点：隆庆元年 1567、郑芝龙 1604—1661、一条鞭法万历九年 1581 推广、VOC 1602 成立；空标题 400；生僻词不编造；结果可直接 POST /library 保存）；puppeteer E2E 16 项全过（新建资料弹窗 → 只填「隆庆开关」+ 一段简介 → 点「✦ 根据简介完善（查史实）」→ 6.2 秒补全：史实·制度 / 来源「中文维基百科·隆庆开关」/ 6 个标签 / 341 字史实要点（含「隆庆元年（1567）…据参考1」）/ 备注 / 维基链接 → 取消不落库）。
- 大纲可视化页（/outline）：解析器 Node 单测 30 项全过（封面：晚明金融海商 / 全六卷创作总纲 / 天启二年（1622）— 康熙元年（1662）/ 一个只会算账的人，掉进一个只认刀的世界 / v5.0；9 编 33 节；6 卷各 5 个子节 + 一句话；4 个节奏分组 1—10/11—18/19—26/27—30；30 章细纲全带 功能/情节/钩子，第1章 遗物—第30章 许心素；行覆盖 1503/1637）；puppeteer E2E 28 项全过（hero 统计、六卷卡与卷一默认展开含核心矛盾/阶段划分/卷末状态、30 章卡与系统状态同步「0 字 · 草稿」、4 分组、第1章细纲默认展开、点第30章切换、去写作台打开第30章、编折叠/全部展开折叠、其他大纲资料展开、全屏编辑 +20 字保存并重新解析、恢复原文一字不差）。
- 云端共享 / 迁移：`server/src/migrate.js` 本地 → 模拟云端库（`novel_workbench_cloudtest`）全量迁移 159 条（8 集合逐一 ✔）；`--check` 一致 ✔；云端删 1 条伏笔后 `--check` 检出 ✘、重跑迁移恢复 ✔；起第二个实例（`PORT=3002 MONGODB_URI=…cloudtest`）模拟「家里电脑连云库」：读到同一部作品（30 章 / 20 人物 / 10 记忆 / AI 状态正常），且在云端改 `dailyGoal` 不影响本地库（两库隔离，切换后共享同一 Atlas 即同步）。
