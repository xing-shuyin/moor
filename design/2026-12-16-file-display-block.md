# 文件展示块（`file`）替代自动文件链接

- 日期：2026-12-16
- 状态：已实现
- 涉及层：web / server（提示词装配）/ docs

## 1. 背景与目标

旧实现会自动把正文行内代码中"像文件路径"的内容变成可点击链接。即使扩了扩展名白名单，模型在解释代码时仍经常只提到文件名或路径，用户并不期望它们是链接；而且行内链接样式受限于正文排版，无法做出文件卡片。

目标：
- 取消按内容猜测的自动文件链接；普通文件名/路径保持行内代码样式。
- 提供显式 Markdown 区块语法，只有模型明确要展示"可预览文件"时才使用。
- 区块渲染为统一的文件卡片（图标、文件名、所在目录、扩展名标签、可点击预览），样式集中在独立 CSS 模块中，方便后续调整。
- 保留已有显式本地 Markdown 链接（`[文本](相对路径)`）点击预览。

## 2. 不做什么（范围边界）

- 不引入新工具/协议/持久化字段；语法只存在于助手输出的 Markdown 文本中。
- 不做块内文件读取或元数据预取（文件大小/行数等仍由右侧预览加载时获取）。
- 不改用户消息里的 `@path` 引用芯片与输入框引用。

## 3. 方案

- 语法：围栏代码块语言标记 `file`，块内每行一个路径（支持多条，兼容列表前缀 `- `/`* `、行内代码包裹；去掉 `:line` / `#Lx` 后缀）：
  ````markdown
  ```file
  apps/web/src/features/chat/MessageItem.tsx
  README.md
  ```
  ````
- 解析：`markdown-blocks.ts` 用 `marked.lexer` 切出 `file` 代码 token；路径非法或块为空时回退为普通代码块，不丢内容。`markdown.ts` 把普通 token 交给 marked 渲染 + DOMPurify 清洗，文件块输出结构化 segment。
- 渲染：`MarkdownBody` 渲染 HTML 段与 `FileBlockCard`；单段纯 HTML 时保持原有单个 `dangerouslySetInnerHTML` DOM，避免无文件块消息产生额外包裹层。`FileBlockCard` 使用 `Icon`（Lucide）与主题 token；无 `onPreviewFile` 时（文件预览里的 Markdown）展示为静态卡片。
- 复用/替换：`MessageItem` 与 `FilePreviewBody` 统一改用 `MarkdownBody`；移除 `linkifyFilePaths` 与 `.md-file-link` 样式。点击解析后的卡片走已有的 `previewFileInSidebar`（含工作区后缀兜底与 `~/...` 展开）。
- 提示词：`apps/server/src/modules/prompts/assemble.ts` 固定追加 `file-cards` 段（优先级 12，位于系统提示词与工作区声明之间），说明只有展示值得预览的文件时才使用 `file`，普通提及路径不要用。设置 → 系统提示词「主要」展示该段，完整预览与 `/api/settings/prompt` 自动包含。

## 4. 备选方案与取舍

- 继续自动 linkify + 掩盖错误：无法区分"随口提到文件名"和"要展示文件"，否定。
- 使用自定义 HTML（`<div class="file">`）：依赖模型手写 HTML，容易被 DOMPurify 清洗且格式不稳定；围栏代码块是模型熟悉的输出形式。
- 增加 `show_file` 工具：需要模型额外工具调用、延迟展示、还要审批/只读策略，成本远高于一个 Markdown 区块。

## 5. 风险与边界情况

- 流式输出中未闭合的 `file` 围栏：marked 会按代码块处理；路径有效即显示卡片，无效则回退普通代码块，不阻塞流。
- 路径不存在：沿用右侧预览错误提示；裸文件名/部分路径仍走工作区唯一后缀匹配兜底。
- 文件块嵌在列表/引用内部：仅顶层 token 会被识别为文件卡片，嵌套时按普通代码块显示（提示词要求独立成块）。
- XSS：普通 Markdown 继续经 DOMPurify；文件卡片由 React 文本渲染路径与文件名，不使用 `innerHTML`。
- 旧对话兼容：历史消息不再自动产生文件链接；如果历史正文没有 `file` 块就只显示代码文本，不修改转录原文。

## 6. 验证计划

- 新增 `parseFileBlockPaths` / `splitMarkdownBlocks` 单元测试（路径清洗、多文件、非法回退）。
- 更新 `assemble.test.ts` 断言 `file-cards` 段存在并位于工作区声明之前。
- `npm run typecheck`、`npm run test`、`npm run build`。
- 真实浏览器：发送/渲染含 `file` 的消息，点击卡片打开右侧预览；普通行内代码不再可点击。

## 7. 实施记录

- 新增 `apps/web/src/markdown-blocks.ts`、`apps/web/src/features/chat/FileBlockCard.tsx`、`apps/web/src/features/chat/MarkdownBody.tsx`、`apps/web/src/styles/45-file-blocks.css`。
- `file-links.ts` 删除自动 `linkifyFilePaths`，新增 `parseFileBlockPaths`；`MessageItem`/`FilePreviewBody` 接入 `MarkdownBody`。
- `assemble.ts` 与设置页提示词列表加入固定 `file-cards` 段。
- 已同步 README、`docs/common-components.md`、`docs/design-philosophy.md`、`docs/project-outline.md`。
