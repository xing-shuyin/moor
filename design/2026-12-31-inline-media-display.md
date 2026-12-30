# 对话内媒体直出（file 块改造）

- 日期：2026-12-31
- 状态：已实现
- 涉及层：server / web / docs（无协议改动，无新工具，无持久化改动）

## 1. 背景与目标

用户问题：对话里展示的「东西」（图片 / 视频 / 音频）应该**直接看到**，而不是先出现一张卡片、再点一次预览才看到内容；视频要能直接点播放器按钮播放。

现状：
- `file` 块（```` ```file ````）只渲染成文件卡片行，图片 / 视频 / 音频都需要再点一次「预览」，而且右侧预览面板对视频 / 音频根本不支持（`FilePreviewBody` 只认 markdown / html / 代码 / 图片 / 二进制占位）。
- 服务端只有 `file/download`、`fs/download`（整文件缓冲、无 Range），没有可供 `<video>` / `<audio>` 边播边取的流式端点。
- Markdown 正文里的 `![alt](local/path.png)` 解析不出工作区路径，本地图片直接 404。

目标（可验证）：
1. `file` 块里的图片一出现就在消息内显示；点击是「放大看细节」（`ImageLightbox`），不是「看到内容」的必要步骤。
2. `file` 块里的视频 / 音频在消息内直接渲染出播放器（`controls` + `preload="metadata"`），点播放键即可播，支持拖动进度（Range 206）。
3. 正文里的本地图片同样内联显示。
4. 非媒体文件（源码、文本、二进制）行为完全不变；非法/缺失文件回退原卡片行，不产生空壳播放器。

## 2. 不做什么（范围边界）

- 不新增 `video` / `audio` / `image` 围栏块：`file` 块已经是「展示指定文件」的唯一语法，媒体属于文件展示的呈现细节，不该让模型多记一套围栏。
- 不新增工具、不新增协议字段、不改转录格式（不把媒体二进制写进 `message_json` / `blobs`）。
- 不做流式转码 / 缩略图 / 波形图 / HLS；只做浏览器原生可解码的容器（`<video>` / `<audio>` 能 Direct Play 的才播，其余回退卡片行 + 下载）。
- 不做视频上传通道（用户附件仍然只支持图片 + 普通文件，见 `attachments/sniff.ts`）。
- 不改文件管理器右键菜单 / 压缩等并行工作（那个方向由 `modules/files` 负责）。

## 3. 方案

### 数据与协议

- 无协议类型新增。只新增一个 HTTP 读端点：
  `GET|HEAD /api/workspaces/:wid/media?path=<相对路径>`（新模块 `apps/server/src/modules/media/`）
  - 401/400：路径越界由 `workspaces/paths.ts` 的 `resolveLocalInside` / `resolveRemoteInside` 拦截（复用既有边界守卫）。
  - 响应头：`Content-Type`（按扩展名）、`Content-Length`、`Accept-Ranges: bytes`、`Cache-Control: private, max-age=0, must-revalidate`、`X-Content-Type-Options: nosniff`。
  - `Range: bytes=a-b` → `206` + `Content-Range`；`a-b` 越界 / 不可满足 → `416`（`Content-Range: bytes */size`）；缺失文件 → `404`；目录 → `400`。
  - 偏移读取：本地 `createReadStream(abs, { start, end })`；SSH 走 SFTP `open` + `read(handle, buf, 0, len, position)`（按请求区间取，不整文件落内存）。
- 媒体类型表（前后端各一份，按扩展名）：图片 `png jpg jpeg gif webp bmp ico avif svg`；视频 `mp4 m4v webm mov mkv avi ogv`；音频 `mp3 wav ogg oga flac m4a aac opus`。未知扩展名 → `application/octet-stream`，前端不会把它当媒体内联。

### 引擎与宿主服务

- 引擎零改动：模型本来就只会输出 `file` 块和普通 Markdown，不需要新工具或新提示词段落。
- `apps/server/src/modules/prompts/assemble.ts` 的 `FILE_CARD_PROMPT_SECTION` 追一句：图片 / 视频 / 音频在 `file` 块里会直接在对话内显示，不需要再在正文里重复描述路径。提示词仍是固定段，不进可编辑 profile。
- 之所以把路由放进独立 `modules/media/` 而不是塞进 `modules/files/`：`modules/files` 当时正被文件管理器并行任务占用；媒体读取只需要 `workspaces.getHostContext()` + `paths.ts` 守卫 + SFTP，是一个自洽的小模块，后续可整体并入 `modules/files`。

### 持久化与降级

- 媒体字节永远按需从工作区文件系统读，不进 `app.db`、不进 `blobs`；对话重放只依赖消息文本里的路径。
- 文件被删 / 被移动 / 权限不足：`media` 端点 4xx → `<img>`/`<video>`/`<audio>` 的 `onError` 触发，该行回退成原来的文件卡片行（预览 / 本地打开 / 下载仍然可用）。
- 服务端未启动 / 无工作区上下文：卡片行照旧。

### 前端交互与组件复用

- `apps/web/src/features/chat/media.ts`（新，纯函数，可测）：
  - `mediaKindOfPath(path): "image" | "video" | "audio" | null`
  - `mediaUrl(workspaceId, path): string`
  - `rewriteLocalMediaImages(html, workspaceId): string` —— 把 sanitize 之后的 `<img src="本地路径">` 改写成媒体端点 URL（`http(s)` / `data:` / `blob:` 原样保留）。
- `FileBlockCard.tsx`：媒体行的卡片体改为内联呈现（`md-media-card` / `md-media-body`），图片复用 `ImageLightbox`（点击放大），视频 / 音频用原生 `<video controls preload="metadata" playsinline>` / `<audio controls preload="metadata">`；头部仍显示文件名、目录、大小与下载按钮（下载地址同时修正为真实存在的 `/file/download?path=`）。
- `MarkdownBody.tsx`：html 段渲染前调用 `rewriteLocalMediaImages`；`MarkdownBlock` 的 memo 依赖加入工作区 id，切换工作区时重新改写。
- 样式进 `apps/web/src/styles/45-file-blocks.css`（`.md-media-*`），只用现有主题 token。

### 对 `docs/design-philosophy.md` 原则的影响

- 端口闭合：无新端口（模型侧无感知，仅复用既有 `file` 块语法）。
- 转录事实源：不变，媒体仍以路径引用。
- 按需加载：无新依赖、无新分包；媒体字节只在消息可见且浏览器决定取时才请求。
- 安全：路径边界沿用 `resolveLocalInside` / `resolveRemoteInside`；SVG 只以 `<img>` 加载（不注入 DOM、不执行脚本）；`nosniff` 防类型混淆；不提供写操作端点。

## 4. 备选方案与取舍

1. **新增 ```` ```video ```` / ```` ```audio ```` 富媒体围栏块**（走 `RichBlocks`）：语法更显式，但要让模型多记一类块、提示词要多一段、解析要多一条分支，且和 `file` 块的职责（展示工作区文件）重叠。否。
2. **给 `file/download` 加 Range 后直接当播放源**：这个端点带 `Content-Disposition: attachment` 且整文件缓冲、走的是 `ProjectFs.readBinary`；改它会影响所有下载语义，也踩在并行任务目录上。否，单开只读端点。
3. **把媒体转 base64 data URL 塞进消息**：体积爆炸（1/3 膨胀）、撑爆转录与内存、无法拖动进度。否。
4. **视频只给缩略图 + 点开模态框**：正是用户不想要的「二次点击」。否。

## 5. 风险与边界情况

- 大文件拖动进度：本地 `createReadStream` 区间读，SSH 按请求区间 `read(position)`；单次区间大小由浏览器决定，服务端不设上限，但只读请求区间，不整文件加载。
- 越界 / 符号链接逃逸：`resolveLocalInside` 已做 realpath 祖先校验。
- 流式输出中的半截围栏：`file` 块逻辑不变（未闭合前仍是普通代码块），媒体行只在块闭合后出现。
- 并发请求同一视频：每次请求独立句柄；客户端 `abort` 时销毁流（`res.on("close")`）。
- 目录、缺失文件、SSH 断线：分别返回 400 / 404 / 5xx，前端回退卡片行。

## 6. 验证计划

- 单测：`apps/web/src/features/chat/media.test.ts`（`mediaKindOfPath` / `mediaUrl` / `rewriteLocalMediaImages`）。
- 服务端单测：`apps/server/src/modules/media/service.test.ts`（Range 解析、206/416、类型表、越界）。
- `npm run test:unit`、`tsc`、前端 `build`。
- 手测：临时工作区放一个 `.png` / 一个 `.mp4`（或 `.webm`）+ 一个 `.mp3`，让模型输出 `file` 块，确认图片直接显示、视频可直接播放并可拖动进度、音频可直接播放；删除文件后刷新确认回退卡片行。
- 临时数据放 `.tmp/`，验证后删除。

## 7. 实施记录

- 新增 `apps/server/src/modules/media/{service,routes,index}.ts` 与 `start-app.ts` 注册。
- 新增 `apps/web/src/features/chat/media.ts` + `media.test.ts`。
- 改造 `FileBlockCard.tsx`、`MarkdownBody.tsx`、`styles/45-file-blocks.css`。
- 更新 `FILE_CARD_PROMPT_SECTION`（`prompts/assemble.ts`）。
- 文档同步：`docs/common-components.md`（媒体块组件条目）、`docs/project-outline.md`（新模块与新路由）。
