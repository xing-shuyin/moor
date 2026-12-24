# 正文渲染美化与富媒体展示块（mermaid / html / svg）

- 日期：2026-12-16
- 状态：已实现
- 涉及层：web / server（提示词装配）/ docs

## 1. 背景与目标

助手正文目前只有基础的 Markdown 样式：段落/标题间距偏紧、表格是朴素边框、行内代码与引用缺少层次，代码块没有语法高亮、语言标签与复制按钮。同时模型只能输出纯文本或 `file` 文件卡片；解释流程、架构、交互演示时只能用 ASCII 或代码片段表达，不够直观。

目标：
- 重写正文排版的视觉层次（标题、段落、列表、引用、行内代码、表格、分隔线、图片、任务列表、details 等），保持两套主题（Silk Dark / Silk Light）与现有 token 体系一致。
- 普通围栏代码块使用 highlight.js 高亮，带语言标签与一键复制按钮。
- 新增显式富媒体展示块（与 `file` 块同一套围栏解析机制）：
  - `mermaid`：流程图、时序图、状态图、类图、ER 图、甘特图、饼图等（按需懒加载 mermaid，跟随主题重渲染，支持全屏放大、图表/源码切换、复制）。
  - `html`：自包含 HTML 片段（内联 CSS/JS），在沙箱 iframe 中渲染为可交互预览，支持预览/源码切换、全屏、复制。
  - `svg`：独立 SVG 矢量图，在沙箱 iframe 中预览，支持预览/源码切换、全屏、复制。
- 渲染失败（如流式输出中的半截 mermaid）不丢内容：显示错误提示并回退展示源码；空块/非法块回退普通代码块。

## 2. 不做什么（范围边界）

- 不引入新工具、协议或持久化字段：语法只存在于助手输出的 Markdown 文本中，旧对话无需迁移。
- 不支持嵌套在列表/引用内部的富媒体块（与 `file` 块一致，只识别顶层围栏 token），提示词要求独立成块。
- 不实现 Markdown 数学公式（KaTeX）与图表编辑/导出图片。
- 不改变用户消息、输入框、工具卡片的渲染。
- HTML 预览不允许访问父页面（无 `allow-same-origin`、无顶层导航/弹窗权限），不执行本地文件读取。

## 3. 方案

- 解析（`markdown-blocks.ts`）：沿用 `marked.lexer` 顶层 token 切分；`MarkdownBlock` 增加 `{ type: "rich"; kind: "mermaid" | "html" | "svg"; source: string }`。围栏语言取首词小写（`htm` 归一化为 `html`），内容去首尾空白后为空则回退普通代码块。
- Markdown 渲染（`markdown.ts`）：
  - 自定义 marked `code` renderer：生成 `.md-code` 结构（头部语言标签 + `data-md-copy` 复制按钮 + `<pre><code class="hljs language-xxx">`），语言受支持时用 highlight.js 高亮（复用已有依赖与 `--hl-*` 颜色 token），否则转义输出。
  - 渲染结果把 `<table>` 包进 `.md-table-wrap`，便于圆角滚动容器与响应式宽度。
  - DOMPurify 继续清洗普通 Markdown；`afterSanitizeAttributes` 为外部 http(s) 链接补 `target="_blank"` 与 `rel="noopener noreferrer nofollow"`。
  - `MarkdownSegment` 增加 `{ type: "rich"; kind; source }` 段，`MarkdownBody` 按段渲染。
- 富媒体组件（`features/chat/RichBlocks.tsx`）：
  - `MermaidBlock`：`await import("mermaid")` 动态分包懒加载；`securityLevel: "strict"`、`suppressErrorRendering: true`；读取 CSS token 构造 `base` 主题变量，随 `useTheme()` 切换重渲染；输入防抖 250ms，失败显示错误条 + 源码。
  - `HtmlPreviewBlock`：`svg` 与 `html` 共用；`html` 用 `sandbox="allow-scripts allow-forms allow-modals"`、`svg` 用 `sandbox=""`；`srcDoc` 注入基于当前主题 token 的基础排版样式；全屏复用 `Modal`（`flushBody`）。
  - 复制通过新增的 `clipboard.ts`（`copyText`）统一实现；`MessageItem` 改为从该模块导入并保留原导出。
- 正文样式：`styles/06-chat-messages.css` 重写 `.md-body` 排版；新增 token（`--md-inline-bg` / `--md-inline-border` / `--md-quote-bg` / `--md-table-head` / `--md-table-stripe` / `--md-mark-bg` / `--md-code-head`）同时写入两套主题；代码块与富媒体块样式放入新模块 `styles/46-rich-blocks.css` 并在 `styles.css` 末尾 `@import`。
- 提示词（`modules/prompts/assemble.ts`）：新增固定段 `rich-blocks`（优先级 13，位于 `file-cards` 与 `workspace` 之间），说明三类围栏的用途与边界（普通正文仍用普通 Markdown，不要滥用，不要嵌套在列表/引用里）。设置 → 系统提示词新增对应只读行（`PromptsPanel`）。
- 复用/替换：`FileBlockCard`、`MarkdownBody` 原有接入点（聊天消息、子代理对话、文件 Markdown 预览）无需改动即可获得新渲染。

## 4. 备选方案与取舍

- 全量自研流程图渲染：工作量大且图表类型有限；直接采用 mermaid 并懒加载分包，首屏体积不变。
- 直接把 mermaid 渲染结果或 HTML 放进 `dangerouslySetInnerHTML` 主文档：HTML 会污染全局样式/可访问父页面；统一用沙箱 iframe 隔离，mermaid 走 strict 安全级别并只注入 SVG。
- 把 HTML 预览放到右侧文件预览/弹窗：需要落盘成文件，打断对话阅读流；内联卡片 + 全屏弹窗即可。
- 引入 KaTeX/图表库等更多渲染器：先不纳入，保持依赖精简；后续可按同样 `rich` 机制扩展。

## 5. 风险与边界情况

- 流式输出：未闭合的 `mermaid` / `html` 围栏会被 marked 当作代码块持续输出；mermaid 渲染失败时显示错误与源码，不阻塞后续输出，闭合后自动重渲染成功。
- XSS：普通 Markdown 仍经 DOMPurify；`html`/`svg` 在无 `allow-same-origin` 的沙箱 iframe 中运行，无法访问父页面 DOM/cookie/localStorage，也禁止顶层跳转与弹窗；mermaid `securityLevel: "strict"` 且不绑定点击函数。
- 主题切换：mermaid 重新渲染、HTML/SVG `srcDoc` 更新基础配色；代码高亮与富媒体块颜色全部来自 token。
- 嵌套围栏：列表/引用内部的 `mermaid`/`html` 不会被识别为富媒体块，按普通代码块展示，不丢内容。
- 大 HTML 片段/复杂图表：iframe 固定默认高度 340px 且可全屏查看；mermaid 画布限高并支持滚动与全屏放大。
- 旧对话兼容：历史消息里的 `mermaid`/`html` 围栏会自动按新规则渲染；无需数据迁移。

## 6. 验证计划

- 更新 `markdown-blocks.test.ts`：`mermaid`/`html`/`svg` 富媒体块切分、空块回退、与普通 markdown 混排。
- 更新 `assemble.test.ts`：包含 `rich-blocks` 固定段并断言其内容。
- `npm run typecheck`、`npm run test`、`npm run build`。
- 浏览器端到端：渲染包含标题/列表/表格/任务列表/引用/代码块（高亮+复制）/mermaid 流程图/HTML 交互片段/SVG 的回复，切换主题并检查全屏与源码切换。

## 7. 实施记录

- 新增：`apps/web/src/clipboard.ts`、`apps/web/src/features/chat/RichBlocks.tsx`、`apps/web/src/styles/46-rich-blocks.css`。
- 修改：`markdown-blocks.ts`、`markdown.ts`、`MarkdownBody.tsx`、`MessageItem.tsx`、`Icon.tsx`、`theme` 相关无改动、`styles/01-tokens.css`、`styles/06-chat-messages.css`、`styles/09-views-files.css`、`styles.css`、`modules/prompts/assemble.ts`、`assemble.test.ts`、`PromptsPanel.tsx`、`markdown-blocks.test.ts`。
- 依赖：`apps/web` 新增 `mermaid`（动态 import 懒加载，独立分包）。
- 文档：已同步 README、`docs/common-components.md`、`docs/project-outline.md`、`docs/design-philosophy.md`。

## 迭代记录

### 2026-12-16：新增 `echarts` 数据图表展示块

- 背景：用户希望在流程图 / HTML / SVG 之外再支持 ECharts 数据图表（折线、柱状、饼图、雷达、仪表盘等）。
- 语法：新增顶层围栏 ```` ```echarts ````（兼容 `echart` 别名），块内为纯 JSON / JSON5 的 ECharts option（支持单引号、无引号键、注释、尾逗号；兼容 `option = {...}` / `const option = {...}` / `export default {...}` 包装）。**不做任何 JS 求值**：`formatter` 等函数会被 JSON5 解析拒绝并回退展示错误 + 源码。
- 解析与校验（`apps/web/src/echarts-option.ts`）：`parseEChartsOption` 必须得到对象且含 `series`（或 `graphic`），空/非对象/空 `series` 给出明确中文错误；`normalizeEChartsLayout` 在默认底部横向 legend 存在且 `grid.bottom < 56` 时将其提升到 56px，避免 ECharts 6 默认底部图例与 x 轴标签重叠。
- 渲染（`features/chat/EChartsBlock.tsx`）：动态 `import("echarts/core" | "echarts/charts" | "echarts/components" | "echarts/features" | "echarts/renderers")` 懒加载（独立分包，首屏不加载），按需注册常用图表与组件（line/bar/pie/scatter/effectScatter/radar/gauge/heatmap/graph/sankey/funnel/treemap/sunburst/candlestick/boxplot/lines/tree/pictorialBar/themeRiver/parallel/chord/custom 与 title/tooltip/legend/grid/dataset/dataZoom/visualMap/toolbox/markPoint/markLine/markArea/geo/calendar/graphic/polar/radar/singleAxis/timeline/aria 等）；读取当前主题 CSS token 注册 `app-silk-dark` / `app-silk-light` 主题（配色、坐标轴、图例、tooltip、radar、dataZoom、gauge 等），切换主题时重建实例；`ResizeObserver` 跟随容器/拖动高度自适应重绘。支持「图表 / 源码」切换、复制源码、全屏放大 Modal、下载 PNG（`getDataURL`，2x，主题背景色）；预览容器默认 360px 高、纵向可拖动调整（160px–85vh）；解析中/渲染中显示加载态，失败显示错误条 + 源码回退。
- 重构：把 `readPalette` / `useCopy` / `RichHeader` / `ViewTabs` 抽到 `features/chat/RichShared.tsx`，供 `RichBlocks.tsx` 与 `EChartsBlock.tsx` 共用；`MarkdownBody` 按 `segment.kind` 分发 mermaid / echarts / html / svg。
- 样式：`styles/46-rich-blocks.css` 增加 `.md-rich-echarts .md-rich-body`（可拖动高度、错误态自适应）、`.md-echarts-canvas`（绝对铺满）、`.md-echarts-loading`、`.md-rich-modal-echarts`；`Icon.tsx` 新增 `chart`（Lucide `ChartColumn`）。
- 提示词：`RICH_BLOCKS_PROMPT_SECTION` 增加 `echarts` 说明与柱状图示例（强调纯 JSON/JSON5、不支持函数）；段标题与设置页 `PromptsPanel` 行同步为 `mermaid / html / svg / echarts`。
- 依赖：`apps/web` 新增 `echarts@^6.1.0`、`json5@^2.2.3`。
- 测试：新增 `apps/web/src/echarts-option.test.ts`（纯 JSON / JSON5 / 包装剥离 / 错误校验 / 不求值函数 / 布局微调），`markdown-blocks.test.ts` 与 `assemble.test.ts` 补充 `echarts` 用例；typecheck、134 项测试、build 通过；临时数据目录真实浏览器验证深浅主题、柱状+折线图、JSON5 环形图、全屏放大、源码切换、复制、错误回退与空围栏回退，控制台无报错。
- 文档：README、`docs/common-components.md`、`docs/project-outline.md`、`docs/design-philosophy.md` 已同步 `echarts`。
