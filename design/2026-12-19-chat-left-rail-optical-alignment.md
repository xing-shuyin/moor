# 对话正文左侧轨道 + 展开面板对齐

- 日期：2026-12-19
- 状态：已实现
- 涉及层：web / docs

## 1. 背景与目标

主对话在极简（胶囊）模式下，所有块的容器左边界都在 `x = 0`，但视觉上左边缘「不齐、乱」：

- 用户消息竖线贴在最左并把正文推到约 18.5px，助手正文与标题、胶囊却在 0px 起步；`h2` 装饰条又额外占 11px；
- 无序 / 有序列表圆点悬空且偏暗，列表项正文比标题缩进约 23px；任务清单复选框、引用块竖线各自为政；
- 胶囊有圆角与内边距、行内代码有底色 + 圆角 + padding，最左视觉起点被推右；
- 展开的工具 / 报错 / 思考面板与窄文本共用同一条左边界，强边框大块在视觉上「向外膨胀」，内部 padding → 标签栏 → stderr 内框层层缩进；
- 引用竖线、标题竖线、用户竖线时有时无、粗细不一，左轴不连续。

第二轮反馈（用户）：展开的工具 / 思考等内容**本身仍要突出**，同时**左侧要和文字对齐，不能向左凸出一块**。

最终目标：

- **轨道轴（rail，`x = 0`）只放标记**：用户消息竖线、`h2` 装饰条、引用块竖线 / 背景、无序 / 有序列表 marker、待办复选框、安静模式折叠行。不放任何整宽块或卡片边框。
- **正文轴（`x = --chat-rail`，18px）**：所有正文、标题、列表项正文、引用正文、胶囊，以及**所有整宽块容器**（普通模式工具 / 思考卡片、极简模式展开的工具 / 思考 / 报错 / 子代理面板、孤立工具结果卡片、错误条）都从这条线开始；面板与文字左对齐，不向左探出轨道。
- 展开面板通过抬升表面、标题 / 状态 / 标签与「打开中的胶囊」高亮来突出，而不是靠向左外扩或左侧装饰竖线（用户明确要求去掉面板左侧竖条）。

## 2. 不做什么（范围边界）

- 不改 ACP 独立对话 / 查看器的私有样式（`features/acp/acp-viewer.css`，`.acpv-*`）。
- 不改文件预览等复用的 `.md-body`（规则全部限定在 `.msg-assistant-body .md-body` 内）。
- 不把胶囊流改成固定列宽网格或单行折叠摘要：保持 `flex-wrap` 自适应宽度与极简密度。
- 不改 Markdown 渲染 / JSX 结构、不改对话数据与设置持久化（纯 CSS 变量与规则）。

## 3. 方案

### Token（`styles/01-tokens.css` 的 `:root` 布局段）

- `--chat-rail: 18px`：左侧悬挂轨道宽度 / 正文轴位置（接近原用户引文正文起点 18.5px）。
- `--chat-optical: 2px`：圆角胶囊 / 行内代码底框向左的光学补偿量。

### 轨道只放标记（`styles/06-chat-messages.css`）

- `.msg-assistant-body`：`padding: 0 0 0 var(--chat-rail)`；普通 / 极简 `assistant-flow` / 流式 `msg-live` / 子代理对话 / 自动任务会话的 `TranscriptStream` 全部复用。
- `.msg-user-body`：竖线统一为 3px `--accent`（与 `h2` / 引用竖线同粗），`padding-left: calc(var(--chat-rail) - 3px)`；编辑态 `.msg.msg-user.msg-editing` 左 padding 对齐正文轴。用户消息上方的 `.msg-notice-badge` / `.msg-pending-badge` 左 margin 对齐正文轴。
- `.msg-assistant-body .md-body` 作用域内：
  - `h2` 去掉左 padding，`::before` 定位到 `left: calc(-1 * var(--chat-rail))`（轨道轴）；标题文字与段落同轴；
  - `ul` / `ol` 去掉左 padding，marker 以 `outside` 悬挂在轨道内；嵌套列表保留 `1.35em` 相对缩进；
  - 待办清单 `li:has(> input[type="checkbox"])` 取消负 margin / 列表符号，复选框 `margin-left: calc(1px - var(--chat-rail))`、`margin-right: calc(var(--chat-rail) - 15px)`：复选框占轨道 1..15px，正文回到 18px；
  - `blockquote` 外扩到轨道（`margin-left: calc(-1 * var(--chat-rail))`），`padding-left: calc(var(--chat-rail) - 3px)`（3px 竖线 + padding = 18px），引用正文与普通段落同轴；
  - 行内代码 `:not(pre) > code`：`margin-left: calc(-1 * var(--chat-optical))`，行首底框左移 2px 抵消圆角 / padding 内缩。
- 安静模式：`.quiet-fold-toggle` 左 margin 对齐正文轴、去掉左 padding；`.quiet-gap::before` 的「···」放在正文轴。

### 所有块容器与文字同轴（不再挂到轨道）

- 普通模式 `.block-card` / `.subagent-card` / `.msg-error` 都在 `.msg-assistant-body` 的内容框内，自然从正文轴开始、宽 100%；`.block-head` / `.block-body` / `.msg-error` 保持原有内边距（10–14px）；`.chat-inner > .msg-error`（回合级错误条）用 `margin-left: var(--chat-rail)` 对齐正文轴。
- 孤立 `tool_result` 行 `.msg.msg-tool`：`padding-left: var(--chat-rail)`，普通模式卡片直接落在正文轴；胶囊模式 `.capsule-row` 再左移 `var(--chat-optical)` 做胶囊光学补偿。
- 极简展开面板（`styles/36-capsule-flow.css`、`40-chat-turn-polish.css`）：
  - `.capsule-flow` 左移 `var(--chat-optical)`（宽 100%），胶囊视觉贴正文轴；这是唯一保留的负向光学偏移，只作用于胶囊行本身。
  - `.capsule-flow > .capsule-body` 与 `.msg.msg-tool > .capsule-row > .capsule-body`：`margin-left: var(--chat-optical)` 抵消胶囊行的 -2px，`width: 100%`，外边框正好落在正文轴（`x = 18px`），与段落、胶囊、标题文字左对齐，不再向左外扩。`40` 只覆盖 `margin-bottom: 4px`，保留左 margin。
  - 面板内边距恢复常规：`.capsule-body` 9/12px、`.capsule-body.tool-detail-card` 10/12px、`.capsule-body.thinking-card` 0（头 / 体由 `.block-head` / `.block-body` 的 10/12px 控制）、`.capsule-body.subagent-body` 6/8px。

### 展开面板的突出（`styles/36-capsule-flow.css`、`25-tool-details.css`、`06-chat-messages.css`）

- **表面**：展开面板改为抬升面板——`background: var(--bg-elev)`、`border-color: var(--border)`、`border-radius: 12px`、`box-shadow: 0 10px 26px shadow 30% + inset 0 1px 0 text 5%`；错误面板为 `color-mix(in srgb, var(--red) 6%, var(--bg-elev))` 底色 + 红色 42% 边框。**不加左侧装饰竖条 / `::before` 色条**。
- **标题 / 状态 / 时长**：`.capsule-body.tool-detail-card .tool-detail-title` 13px / 650 / `--text-strong`；`.tool-status` 改为带圆角的浅色胶囊（green / red / amber soft 底）；`.tool-duration` 加浅色胶囊底（`--glow-025`）。
- **标签栏**：`.capsule-body .tool-detail-tabs` 底部分隔线提升到 `--border`；激活标签用 `--accent-soft` 底 + `--text-strong` 字；错误激活标签用 `--red-soft` 底 + `--red-text` 字。
- **思考面板**：内部 `.block-head` 背景透明（hover 为 text 4%），首个图标用 `--plugin-purple`，`.block-label` 12.5px / 650 / `--text`；与工具面板共用抬升表面（无左侧色条）。
- **打开中的胶囊**：`.capsule.open` 用 `--accent-soft` 底 + 42% accent 内描边；`.capsule.err.open` 用 20% red 底 + 50% red 内描边；`.capsule.thinking.open` 用 16% purple 底 + 45% purple 内描边；hover 稍加深。这样能一眼看出面板属于哪个胶囊。

## 4. 备选方案与取舍

- **展开面板外扩到轨道（第一版尝试）**：能让面板边框和用户 / 标题竖线共轴，但面板整体比文字宽出 18px，用户反馈「左侧要和文字对齐，不要凸出来一块」；改为面板与文字同轴，rail 只留给标记；放弃外扩。
- **所有标记用负 margin 挂到正文轴左侧、正文轴仍在 0**：列表 / 用户消息 / 标题条能对齐，但圆角胶囊、行内代码与卡片边界仍集中在 `x = 0`，且没有统一的 18px 视觉节奏；放弃。
- **胶囊改固定列宽网格 / 单行摘要**：窄主区（约 466px）行数翻倍且改变「自适应胶囊」语义；放弃。
- **只改极简模式、普通模式不动**：普通模式同样有用户竖线 / 标题条冲突且共享 `MessageItem` 样式；放弃。
- **改 Markdown 渲染输出包一层 gutter 元素**：纯 CSS 已能达成且无 DOM 变化、不影响预览；放弃。

## 5. 风险与边界情况

- **窄屏 / 窄主区**：轨道在 `.chat-inner` 内，不依赖滚动容器 padding；`max-width: 720px` 时 `.chat-scroll` 左 padding 12px 仍不会产生横向滚动。正文可用宽度少 18px（466px 主区约 4%）。
- **长有序列表编号**：`ol` marker 悬挂在轨道内，两位数编号可能略探出轨道左侧（仍在 `.chat-scroll` padding 内，不会裁剪）。
- **混合富媒体分段**：`MarkdownBody` 多段时正文 HTML 包在 `.md-html-segment` 内，选择器均为后代选择器；富媒体块 / 代码卡片按正文轴对齐。
- **嵌套列表 / 引用 / 待办**：嵌套列表保留相对缩进；引用块内嵌套元素在引用内容框内排布；待办复选框按 18px 轨道计算。
- **浅色 / 深色主题**：只用 `--bg-elev`、`--border`、`--accent`、`--red`、`--plugin-purple`、`--shadow-color` 等既有 token，无硬编码颜色。
- **自动任务会话流与子代理对话**：`TranscriptStream` / `.chat-inner` 内的 `MessageItem` 共用 `.msg-*` 规则，一并获得轨道对齐与面板样式；不涉及服务端。

## 6. 验证计划

- `npm run typecheck`、`npm test`、`npm run build`。
- 浏览器端真实对话（只读查看现有会话，不改数据）：普通 / 极简 / 安静折叠 / 安静 + 深色 / 浅色主题；核对正文轴、轨道标记与展开面板左边缘重合；无横向溢出；窄主区（左右面板展开）检查。
- 静态探针页检查思考 / 子代理 / 错误 / 工具四类展开面板的表面、对齐、无左侧装饰竖线与内部标题起点；用完清理。

## 7. 实施记录

- **Token（`styles/01-tokens.css`）**：`:root` 布局段新增 `--chat-rail: 18px`、`--chat-optical: 2px`。
- **`styles/06-chat-messages.css`**：
  - 保留第一轮的轨道标记规则（用户竖线 3px + `calc(var(--chat-rail) - 3px)`、编辑态、消息内 `.md-body` 的 h2 / 列表 / 待办 / 引用 / 行内代码规则、安静折叠行）。
  - 移除第一轮为 `.display-normal .msg-assistant-body > .block-card / .subagent-card / .msg-error` 写的向左负 margin 外扩与 17px 左 padding，恢复卡片常规内边距（`.block-head` 7/10px、`.block-body` 10/12px、`.msg-error` 7/10px、思考卡 body 10/14/12px）；`.capsule-body` 基础 padding 恢复 9/12/10px。
  - 新增 `.chat-inner > .msg-error, .transcript-stream > .msg-error { margin-left: var(--chat-rail) }`；`.msg.msg-tool` 增加 `padding-left: var(--chat-rail)` 且 `.capsule-row` 左移 `var(--chat-optical)`。
  - 胶囊打开态高亮：`.capsule.open`、`.capsule.err.open`、`.capsule.thinking.open` 的 tone 底色 + 内描边与 hover。
- **`styles/36-capsule-flow.css`**：`.capsule-flow > .capsule-body` 与 `.msg.msg-tool > .capsule-row > .capsule-body` 改为 `width: 100%; margin-left: var(--chat-optical)`（抵消胶囊行的 -2px，面板左边缘落在正文轴）；新增抬升面板表面（`--bg-elev` / `--border` / 12px 圆角 / 阴影 + 顶部内高光；错误面板 5% red 底色 + 42% red 边框）。**迭代**：初版曾用 `::before` 在面板左边缘画 3px 主题色竖条（accent / red / purple），用户反馈「去掉那个左边的竖线」后已整段移除；面板突出完全由抬升表面、边框、头部强化与打开态胶囊高亮承担。
- **`styles/25-tool-details.css`**：`.capsule-body.tool-detail-card, .capsule-body.thinking-card` padding 恢复 `10px 12px`；新增面板头部强化（`.tool-detail-title` 13px/650、`.tool-status` 三态胶囊底、`.tool-duration` 胶囊底、tabs 底边 `--border`、激活 tab accent/red soft 底）与思考卡头部（透明底、紫色图标、`.block-label` 12.5px/650）。
- **`styles/29-subagent-card.css`**：`.capsule-body.subagent-body` padding 恢复 `6px 8px`，删除普通模式子代理卡左 padding 覆盖。
- **`styles/30-inbox.css` / `34-tool-refs.css`**：`.msg-notice-badge`、`.msg-pending-badge` 左 margin 对齐正文轴（保留）。
- **文档同步**：`README.md`、`docs/design-philosophy.md`、`docs/project-outline.md` 描述最终版（面板与文字同轴 + 抬升表面 / 头部强化 / 打开态胶囊高亮，无左侧竖条），不再提卡片挂轨道或面板色条。
- **验证**：
  - `npm run typecheck` 通过；`npm run build` 通过（更新 `apps/web/dist`）；`npm test` 首次全量 82 文件 / 458 用例通过。复跑时 `apps/server/src/modules/auto/io/loop.test.ts` 末尾 4 个未显式设置 timeout 的真实 git 用例在默认 5s 下偶发超时（`mutation.test.ts` 亦偶发 1 例），用 `--testTimeout=60000` 单独运行 `loop.test.ts` 31/31 通过；属既有重 I/O 用例的计时抖动，与本次纯 CSS 改动无关。
  - 浏览器只读查看现有 `pi-web-ui` 对话（`http://127.0.0.1:8787`，主区宽 549.3px）：极简模式展开 `bash 251ms` 普通面板与 `bash 203ms` 报错面板，段落 / 列表正文左边界 18px，面板左边界 18px、右边界 549.3px（与正文同宽），面板内标题 / 标签栏 / 结果面板 30.7px（18 + 边框 + 12px padding）互相一致；胶囊左边界 16px（-2px 光学补偿）；`.chat-scroll` 无横向溢出（scrollWidth − clientWidth = 0）；深色 / 浅色主题截图均突出且左对齐。
  - 普通模式：段落左边界 18px、工具卡片左边界 18px、右边界 549.3px，卡片头部 padding 10px / 正文 12px，无溢出；轨道上的 H2 竖线与列表 marker 保持不变。
  - 静态探针页（`.tmp/ui-probe/`，内嵌构建 CSS，去掉竖线前）：段落 / H2 / 列表正文 18px，引用块正文 17.7px（约 18）；四类展开面板均为 `left = 18px, right = 852px`（容器内宽 852px），表面 `rgb(29, 32, 39)`（错误为 5% red 混合 `--bg-elev`）；胶囊左边界 16px。去掉面板 `::before` 竖线后重新构建并在浏览器确认面板只剩 12px 圆角边框与抬升表面。
  - 清理确认：临时探针目录 `.tmp/ui-probe/` 已删除；浏览器探针标签页已关闭；`.tmp/` 仅剩原有服务日志，`data/` 未被写入。

## 8. 后续修正（列表 marker 与 3px 轨道光学共轴）

- **问题**：原规则把 `ul / ol` 的 `padding-left` 置 0、保留原生 `::marker` 悬挂。原生 marker 的定位随字体度量与 DPR 变化：在 1x 下 5px 圆点墨迹占据 `x = 1..5`（中心 3），3px 轨道条占据 `x = 0..3`（中心 1.5），圆点比竖条中心偏右 2px；有序编号 1 位 / 2 位编号中心分别偏右约 6.5px / 2px；2x 下原生 marker 偏移更大且与 1x 不成比例。因此列表标记与 H2 竖条、引用左边框、用户竖线不在同一垂直轴上。
- **方案**：仅对 `.msg-assistant-body .md-body` 顶层列表（含 `.md-html-segment` 包裹的多段 HTML，以及 `.md-body` 直出两处）隐藏原生 `::marker`（`content: ""`），用 `li::before` 绝对定位绘制：
  - 无序：5px 实心圆点，`left: calc(1.5px - var(--chat-rail) - 2.5px)`、`top: calc(0.85em - 2.5px)`，圆心落在轨道 3px 描边中心（正文左缘向左 18px，即消息左缘 1.5px）。
  - 有序：`content: counter(list-item) "."`，`left: calc(1.5px - var(--chat-rail))`、`top: 0`、`translateX(-50%)`，1 位 / 2 位编号视觉中心都落在同一轴线；沿用 accent 色、650 字重、等宽数字与 `nowrap`。`counter(list-item)` 自动遵循 `start` / `reversed` 与嵌套计数。
  - `li` 设 `position: relative`；`li:not(:has(> input[type="checkbox"]))::before` 排除待办项，复选框保持既有 18px 轨道对齐规则；嵌套列表（`li > ul/ol`）保留原生 marker 与 1.35em 相对缩进。
- **验证**（静态探针页，`apps/web/src/styles.css` 源码直接加载；Chrome headless 1x 与 2x）：
  - 1x（消息左缘 x=20）：H2 竖条像素 20–22、圆点 19–23、有序编号 1 位 16–26 / 2 位 12–30、引用边框 20–22，换算几何中心均为 x = 21.5；修改前圆点 21–25（中心 23.5，偏右 2px），编号中心 28.0 / 23.5（偏右 6.5 / 2px）。
  - 2x：H2 竖条 CSS 20–22.5（中心 21.25），圆点 CSS 19–23.5（中心 21.25），有序编号 1 位 16–26.5、2 位 12–30.5，与 1x 一致按 CSS 像素共轴。
  - 多段 `.md-html-segment` 包裹场景同结果；嵌套列表缩进与原生 marker 不变；待办列表无额外圆点、复选框位置不变；松散列表（`li > p`）、`ol reversed`、`ol start=10` 编号与首行基线对齐正确。
  - `npm run typecheck`、`npm run build` 通过；临时探针文件在 `.tmp/ui-probe/`，完成后清理。

## 9. 迭代：无序列表 marker 改为「轨道刻度」竖条（选定 A 方案）

- **背景**：5px 圆点太小且离正文 13px，多行条目换行后只有首行有标记，条目边界仍不明显。在 `design/chat-list-proposals/index.html` 对比 6 个方向（轨道刻度 / 圆点细线 / 圆点导引 / 条目卡片 / 序号徽标 / 时间线导轨）后选定 A。
- **方案**（`styles/06-chat-messages.css`，只作用于消息内 `.md-body` 顶层列表）：
  - 无序项 `::before` 由 5px 圆点改为 2px 渐隐竖条：`left: calc(1.5px - var(--chat-rail) - 1px)`（中心仍在 1.5px 轨道轴）、`top/bottom: 0.26em` 贴合条目全高（包含换行续行）、`border-radius: 2px`、`linear-gradient(180deg, accent 88% → 36%)`。
  - 顶层非待办 `ul > li` 间距 0.66em、`ol > li` 间距 0.5em，让竖条在条目边界自然断开；待办项保持原间距与复选框规则，嵌套列表保持原生 marker 与 1.35em 缩进。
  - 有序编号改为 `right: calc(100% + 3px)` 右对齐到正文轴前 3px（1 位 / 2 位数字右缘一致），其余 accent 色 / 650 字重 / 等宽数字不变。
  - 正文与换行续行继续落在 `--chat-rail: 18px` 正文轴，不动。
- **验证**：Chrome headless 加载 `apps/web/src/styles.css` 探针：顶层 `ul / ol` 项正文相对正文轴偏差 0px；竖条几何 `x = 0.5–2.5`（中心 1.5，与 h2 竖条 / 引用竖线同轴）；有序编号右缘在正文轴前 3px；待办项无 `::before`、嵌套列表不变；`npm run build` 通过；临时探针文件已清理。
