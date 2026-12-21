# 家里电脑部署说明（给家里的 WorkBuddy 直接执行）

> 这份说明来自办公室的 WorkBuddy「小智」。家里电脑要做的事只有一件：把 `novel-workbench-system-portable.zip` 跑起来，并连上已经配好的 MongoDB Atlas 云库（数据与办公室实时共享）。**凭据已写在压缩包内的 `server/.env` 里，不需要重新填写**，按下面步骤照做即可。

## 0. 先确认手里有什么

- 文件：`novel-workbench-system-portable.zip`（约 2MB，已含最新构建的 `client/dist` 与 v6 总纲大纲页图片资源 `client/dist/outline-assets/`；用户会放在桌面 / 下载 / 网盘下载目录，不确定位置先找一下：macOS `mdfind -name novel-workbench-system-portable.zip`，Windows 在 `%USERPROFILE%\Downloads`、`Desktop` 里找）。
- 技术栈：Vue 3 + Vite 前端（已构建好 `client/dist`，**不用再 build**）、Node.js/Express 后端、MongoDB Atlas 云库。
- **不需要安装 MongoDB**（数据在云端）。不需要任何全局依赖，只要 **Node.js ≥ 18**（推荐 20/22）。

## 1. 解压并进入目录

- macOS / Linux：
  ```bash
  unzip novel-workbench-system-portable.zip -d ~/novel-workbench
  cd ~/novel-workbench/novel-workbench-system
  ```
- Windows（PowerShell）：
  ```powershell
  Expand-Archive -Path "$HOME\Downloads\novel-workbench-system-portable.zip" -DestinationPath "$HOME\novel-workbench" -Force
  cd "$HOME\novel-workbench\novel-workbench-system"
  ```
- 确认目录里有 `package.json`、`server/`、`client/`、`README.md`。

## 2. 检查 Node.js

- `node -v` 应 ≥ v18（v20/v22 更好）。
- 没有或太低 → 引导用户安装：
  - macOS：`brew install node`（没有 brew 就去 https://nodejs.org 下载 LTS 安装包）
  - Windows：去 https://nodejs.org 下载 LTS（Windows Installer .msi），装完重开终端
- 装好后 `node -v`、`npm -v` 再确认。

## 3. 安装依赖（只需一次，约 2—3 分钟）

```bash
npm run install:all
```

- 若下载很慢 / 失败（国内网络）：先 `npm config set registry https://registry.npmmirror.com`，再重跑 `npm run install:all`。

## 4. 启动（后台运行，别占住终端）

```bash
npm start
```

- 请以「后台任务」方式运行并保持进程存活，端口 3001。
- 看到 `[server] 墨海小说写作工作台已启动： http://127.0.0.1:3001` 即成功；首次连接 Atlas 可能慢 5—10 秒。

## 5. 验证（必须逐项做，把结果报给用户）

| 检查 | macOS | Windows PowerShell | 期望 |
|---|---|---|---|
| 健康 | `curl -s http://127.0.0.1:3001/api/health` | `curl.exe -s http://127.0.0.1:3001/api/health` | `{"ok":true,"db":"connected",...}` |
| 云端数据 | `curl -s http://127.0.0.1:3001/api/projects` | 同左 | 1 部作品《天启账房：我的账本比刀快》，`stats.chapters: 30`、`characters: 20`、`openForeshadow: 6`、`memory: 10` |
| AI 助手 | `curl -s http://127.0.0.1:3001/api/ai/status` | 同左 | `"configured":true` |
| 页面 | 打开（或 present）`http://127.0.0.1:3001` | 同左 | 总览显示《天启账房：我的账本比刀快》30 章 |

全部通过后告诉用户：**已启动，打开 http://127.0.0.1:3001 即可写作，数据与办公室实时共享（云库）。**

## 6. 连不上云库怎么办（最常见：IP 白名单）

- 症状：`/api/health` 返回 `db: disconnected`；或启动报 `MongooseServerSelectionError` / `Could not connect to any servers in your MongoDB Atlas cluster` / `IP ... is not in the whitelist`。
- 原因：Atlas 的 Network Access 目前只放行了办公室出口 IP（119.161.101.45）。
- 处理：请用户打开 https://cloud.mongodb.com 登录 → 进项目 **Project 0** → 左侧 **SECURITY → Network Access** → **Add IP Address** → 填 `0.0.0.0/0`（或点 **Allow Access from Anywhere**）→ Confirm，等 1—2 分钟 → 重新验证 `/api/health`。
  - 登录账号：`505753601@qq.com`，密码：`MhKpZRL!@bWSLSdkg`（仅用户本人使用，勿外传）。
- 其它：`bad auth` → `server/.env` 的连接串被改坏了（不要改它，密码以 .env 内为准）；端口 3001 被占用 → `PORT=3002 npm start` 并在验证时换端口；都排不掉 → 把报错原文发回办公室的「小智」。

## 7. 禁忌（务必遵守，避免数据事故）

- **禁止运行** `node src/migrate.js ... --to ...` 或 `npm run migrate`：迁移脚本会**清空并覆盖云端库**！数据已在云端，不需要任何迁移。
- 禁止运行 `npm run seed`、`npm run seed -- --reset`；禁止在系统里点「重置为示例数据 / 清空全部内容 / 删除当前作品」。
- 不要修改 `server/.env` 里的 `MONGODB_URI`、`DEEPSEEK_API_KEY`、`AUTO_SEED`（已配好）；不要把 `.env` 内容发到任何公开地方。
- 不要在家里再起第二个连云库的实例做“测试”（共用同一份数据，正常一个就够）。
- 需要备份：用系统内「数据与设置 → 导出 JSON 备份」。

## 8. 以后每天怎么用

- 启动：`cd <解压目录>/novel-workbench-system && npm start`
- 浏览器：http://127.0.0.1:3001（建议加书签）
- 停止：终端 Ctrl+C，或停止对应的后台任务
- 主要页面：总览 / 写作台 / 大纲（总纲可视化）/ 人物库 / 世界观 / 时间线 / 伏笔台 / 资料库 / 记忆库 / 上下文包 / 数据与设置

## 9. 完成后的汇报模板

> 已在家里电脑启动「墨海」小说写作工作台：http://127.0.0.1:3001
> 云库连接：`db: connected`；读到《天启账房：我的账本比刀快》（30 章 / 20 人物 / 8 设定 / 79 时间线 / 6 伏笔 / 5 资料 / 10 记忆）；AI 助手已配置。
> 停止方式：……
