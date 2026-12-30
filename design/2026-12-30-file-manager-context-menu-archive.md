# 文件列表右键菜单优化：压缩 / 压缩并下载 / 上传文件夹 / 在文件资源管理器中显示

- 日期：2026-12-30
- 状态：已实现
- 涉及层：protocol / server / web / docs
- 参考项目：`D:\pi-web-ui`（`web/src/features/right-panel/use-file-context-menu.ts`、`web/src/file-transfer.ts`、`server/file-archives.ts`、`server/file-transfer-routes.ts`、`server/shell-activate.ts`）

## 1. 背景与目标

右侧文件栏（`features/files/`）的右键菜单只有预览/新建/上传/重命名/复制/删除/复制路径，缺原项目里的传输类动作：
打包下载（文件夹无法直接下载）、压缩、文件夹上传、在系统文件管理器中定位。菜单项也没有分组，条目多时难以扫读。

目标（用户可感知）：

1. 文件/文件夹右键 →「压缩为 .tar.gz」「压缩并下载」；
2. 目录右键与列表空白右键 →「上传文件夹到此处」（递归上传，保留目录结构）；
3. 文件/目录/当前目录右键 →「在文件资源管理器中显示」（本机工作区）；
4. 菜单按 打开/定位 → 引用 → 压缩 → 新建 → 编辑 → 复制路径 → 删除 分组，分隔线对齐原项目的 `contextmenu.file` 分组顺序。

## 2. 不做什么（范围边界）

- **不做解压**（原项目的 `host:file-extract`）：本次需求只提压缩与下载；解压涉及目标目录与冲突策略（skip/overwrite/error）弹窗，另立需求。
- 不引入 `tar` / `yauzl` 等 npm 依赖：打包在 `files/archives.ts` 里用 `node:zlib` + 手写 ustar/PAX 头实现，服务端零新增依赖。
- 不新建第二套传输路由（原项目是 `/api/file-transfer/*` 独立一套）：直接扩展既有 `/api/workspaces/:id/fs/*` 路由族。
- 不做「自定义文件管理器」（原项目 Windows 下读注册表探测 Directory Opus 等）：本机定位直接走系统默认（Explorer / Finder / xdg-open）。
- 不改 `packages/engine`、不改 WS 通道、不落库。

## 3. 方案

### 协议（`packages/protocol/src/index.ts`）

- `FsPathInput`（`{ path }`，Zod）——压缩 / 定位的绝对路径输入。
- `FsArchiveResult`（`{ path, name }`）——原地压缩后的归档路径与名字。

### 服务端（`apps/server/src/modules/files/`）

- `archives.ts`（新）：`createTarGz(source, outputDir?)` 把文件/文件夹打包为 `<name>.tar.gz`（默认与源同级），
  用 `open(..., "wx")` 独占创建、同名时退化为 `<name>-2.tar.gz`…，绝不覆盖已有归档；
  限制 20,000 条目 / 1 GiB 输入（超限 413 `archive_too_large`）；**跳过符号链接与特殊文件**（pnpm 式 `node_modules` 链接场不能把压缩打挂）；
  长路径用 PAX `path` 记录，检查头校验和；`createTempArchive` 供「压缩并下载」在系统临时目录生成后清理。
- `browser.ts`：`HostFs` 新增 `statKind(abs)`（本地 `stat` / 远端 SFTP `stat`），供压缩与定位判断文件/目录。
- `service.ts`：
  - `compressHost`：本地走 `createTarGz`；SSH 工作区在远端 `tar -czf`（同一 exec 里先算空闲名字）；
  - `downloadArchiveHost`：本地建临时归档后 `createReadStream` 流式返回；SSH 建远端 `/tmp/moor-dl-*.tar.gz` 后经 SFTP read stream 返回；两者都带 `cleanup()`，下载上限 200 MiB（超限提示改用「压缩」再下载）；
  - `revealHost`：仅本地工作区（SSH 直接报错「SSH 工作区文件无法在本机文件资源管理器中显示」）；Windows `explorer.exe /select,<file>` 或 `/n,<dir>`、macOS `open -R <file>` / `open <dir>`、Linux `xdg-open <parent|dir>`，detached 启动，与 `openLocal` 共用 `launchDetached`。
- `routes.ts`：`POST /api/workspaces/:wid/fs/compress`、`GET /api/workspaces/:wid/fs/archive`（`Content-Disposition` + `Content-Length`，结束/关闭后清理临时归档）、`POST /api/workspaces/:wid/fs/reveal`。

### 前端（`apps/web/src/features/files/`）

- `fileTransfer.ts`（新，交互模型参考原项目 `web/src/file-transfer.ts`）：
  - `pickDirectoryEntries()`：优先 `window.showDirectoryPicker`（能带出空目录），不可用返回 `null`；
  - `folderEntriesFromFileList()`（纯函数）：`webkitdirectory` 回退时由 `webkitRelativePath` 反推目录条目；
  - `uploadFolderEntries()`：先 `fs/mkdir` 建目录（服务端递归），再逐个 `fs/upload`；单文件 25 MiB / 20,000 条目预检与路径化报错；
  - `compressAndDownload()`：`fetch` 归档接口 → `Content-Disposition` 取名 → blob 保存，服务端错误以消息形式抛给调用方（不会变成坏下载文件）；
  - `joinHostPath` / `archiveNameFromDisposition`（纯函数）。
- `useFileTree.ts`：新增 `compressTarget` / `compressDownloadTarget` / `revealTarget` / `pickUploadFolder` / `handleUploadFolderPicked` 与 `folderInputRef`；`canReveal = workspace?.kind === "local"`；
  `openContextMenu` / `openListMenu` 按分组重排（打开/定位 → 引用 → 压缩 → 新建 → 编辑 → 复制路径 → 删除）；
  反馈全部走既有 `notify` toast（开始/完成/失败带路径），不新增弹窗或进度组件。
- `FileTreeList.tsx`：追加隐藏的 `<input type="file" webkitdirectory>`（回退用）。

### 前端交互与组件复用

复用 `ContextMenu`（`src/context-menu.tsx`）、`Icon`（新增使用已有 `archive` / `folder`，未加新图标）、`notify` toast 与 `.file-row` 样式；无新增 CSS。

## 4. 备选方案与取舍

| 决策点 | 选定 | 考虑过 | 原因 |
|---|---|---|---|
| 打包实现 | 零依赖手写 ustar/PAX + zlib | 加 `tar` 依赖；调系统 `tar` | 服务端依赖已够重；系统 `tar` 在 Windows/macOS 行为不一致 |
| 归档格式 | 一律 `.tar.gz` | `.zip` | 压缩走 zlib 即可，浏览器下载 `.tar.gz` 全平台可解；zip 需要额外实现或依赖 |
| 同名归档 | 自动 `-2/-3` 后缀 | 覆盖 / 直接报错 | 连续压缩两次不该报错，也不该默默覆盖用户数据 |
| 归档中的符号链接 | 跳过 | 拒绝整包（原项目行为） | 前端仓/`node_modules` 大量符号链接，整包拒绝会让文件夹压缩几乎不可用 |
| 上传文件夹路由 | 复用 `fs/mkdir` + `fs/upload` | 新增 `fs/upload-tree` 多部分路由 | 不新增第二条上传链路；25 MiB 单文件上限沿用既有常量 |
| 进度反馈 | toast 开始/结束提示 | 原项目的 FileTransferDialog 进度弹窗 | 需求未提进度弹窗；先保持最小实现，后续如需可加 |
| 在资源管理器中显示 | 系统默认 explorer/finder/xdg-open | 原项目的自定义 file-manager.json + 注册表探测 | 需求只要求定位；自定义打开器属于额外配置面 |

## 5. 风险与边界情况

- 压缩期间源文件被改动：读取字节数与 `stat` 不符时中止并删除半成品（不产出损坏归档）。
- 压缩根目录（`/`、`C:\`）与符号链接源：直接拒绝（400）。
- 大目录：20,000 条目 / 1 GiB 输入、200 MiB 下载上限，超限给出明确中文提示。
- SSH 工作区：压缩/压缩下载走远端 `tar` + SFTP 流；「在文件资源管理器中显示」按钮不显示（`canReveal=false`），直接调接口也返回明确错误。
- 浏览器不支持 `showDirectoryPicker`（Firefox/Safari）时回退 `webkitdirectory`，空目录不会上传（文件系统 API 限制）。
- 下载失败：压缩下载用 `fetch` 解析错误体，异常以 toast 呈现；「下载」单文件仍用原 `a[download]` 流式下载。

## 6. 验证计划

- `npm run typecheck` / `npm run test`（新增 `apps/server/src/modules/files/archives.test.ts`、`apps/web/src/features/files/fileTransfer.test.ts`）/ `npm run build`。
- 隔离数据目录起真实服务（`.tmp/` 下临时 dataDir + 临时工作区）：`POST /fs/compress` → 归档存在且解包内容正确；`GET /fs/archive` 返回 `application/gzip` + `Content-Disposition`；`GET /fs/archive` 对不存在路径报错；`POST /fs/reveal` 对 SSH/不存在路径返回错误；`fs/mkdir` + `fs/upload` 组合复现文件夹上传。
- 临时数据目录与脚本验证后删除（`docs/dev-conventions.md`）。

## 7. 实施记录

- 新增：`apps/server/src/modules/files/archives.ts`（+ `archives.test.ts`）、`apps/web/src/features/files/fileTransfer.ts`（+ `fileTransfer.test.ts`）、本设计文档。
- 修改：`packages/protocol/src/index.ts`（`FsPathInput` / `FsArchiveResult`）、`apps/server/src/modules/files/{browser,service,routes}.ts`、`apps/web/src/features/files/{useFileTree.ts,FileTreeList.tsx}`。
- 未做：解压（zip/tar 展开）；上传/压缩进度弹窗；Windows 自定义文件管理器探测。
