# 工具与思考详情美化（第一批）

- 日期：2026-12-16
- 状态：已实现
- 涉及层：web / docs

## 1. 背景与目标

工具与思考详情已有统一结构（状态/耗时、参数/结果分段、复制、限高滚动），但参数与结果全是纯文本 `<pre>`，错误调用需要用户再次点击才能看到原因，普通模式思考默认完整展开且缺少折叠控制，复制反馈较弱。目标：
- 参数按工具类型结构化展示：命令工具（bash / bg_task start）显示带高亮的 shell 代码块与附加参数芯片；edit 显示红删绿增的行级 diff；write 显示按扩展名高亮的文件内容；其余工具参数 JSON 高亮。
- read / write / edit 等文件类工具详情头部提供「预览文件」按钮，复用现有 `onPreviewFile` 在右侧栏打开。
- 失败的工具调用在普通模式与极简模式都自动展开一次错误详情（用户手动收起后不再弹出）。
- 复制按钮成功时显示绿色「已复制」并带对勾缩放微动效。
- 普通模式「思考过程」默认折叠，头部摘要显示字数/行数；展开后的长思考（>8 行或 >520 字）默认渐隐截断，带「展开完整思考（N 行 · M 字）」与「收起」。
- 不引入新工具、协议或持久化字段；不改变工具执行语义。

## 2. 不做什么（范围边界）

- 不做第二阶段的结构化结果视图（统一 diff 视图、grep 分组可点击、JSON 结果表格化、参数/结果 tab 切换）。
- 不做运行态流式尾部跟随与 spinner→对勾过渡动效。
- 不把思考正文改造成 Markdown 渲染（仍为 `pre-wrap` 文本）。
- 不给 `question` 卡片套用通用参数视图（保持 `QuestionDetail` 专属渲染）。

## 3. 方案

- 纯函数（`apps/web/src/features/chat/tool-detail.ts`，+ `tool-detail.test.ts`）：
  - `commandOfToolCall`：bash/shell/exec/terminal 与 `bg_task action:start` 的 command。
  - `previewableToolPath`：read/write/edit/patch/apply_patch/view_image 的 `args.path`。
  - `writeContentOfToolCall` / `editTextsOfToolCall`：write 内容、edit 的 oldText/newText。
  - `toolArgChips`：action/name/cwd/timeoutMs/offset/limit 芯片。
  - `diffLines`：LCS 行级 diff（CRLF 归一化，忽略末尾空行，空输入返回空数组；>500 行或 >160k 单元格回退整段删除+新增）。
- 高亮复用：`markdown.ts` 导出 `highlightSource(source, language)`（基于已有 highlight.js 与 `FENCE_LANG_ALIASES`，超长/未知语言自动转义），正文代码块 `highlightFenceCode` 改为调用它；工具详情用它高亮 bash 命令、write 内容与参数 JSON。
- 组件（`MessageItem.tsx`）：
  - `ToolDetailSections` 新增 `onPreviewFile`，新增 `ToolCodeBlock` / `ToolDiffBlock` 小组件；参数区按 command → diff → content → JSON 选择展示，复制按钮按展示内容复制（命令 / 写入内容 / 完整 JSON）；状态行在存在可预览路径时显示「预览文件」按钮。
  - `CapsuleFlow` 新增 `onPreviewFile` 透传给 `ToolDetailSections`；`AssistantFlow` / `AssistantView` 两处渲染均传入。
  - `BlockCard` 初始化与 `tone` 变为 `err` 时自动展开（`useEffect([tone])`，用户收起后不会反复弹出）。
  - `CapsuleFlow` 用 `useEffect` + `autoExpandedRef<Set<key>>` 在错误结果出现时自动加入 `expanded` 一次；独立 `ToolResultPill` 错误默认展开。
  - `ThinkingDetail` 增加折叠状态（长文本初始折叠，短文本默认展开）；`AssistantView` 思考卡片 `defaultOpen={false}`，`meta` 为 `字数 · 行数`。
  - 所有复制按钮统一加 `copied` class，VS 样式 `.tool-copy-btn.copied` 绿色高亮 + `tool-copy-pop` 动画。
- 样式（`styles/25-tool-details.css`）：`.tool-copy-btn.copied`/`@keyframes tool-copy-pop`、`.tool-detail-open`、`.tool-detail-pre code`、`.tool-arg-chips`/`.tool-arg-chip`、`.tool-diff*`（绿增红删）、`.thinking-detail-meta .spacer`、`.thinking-detail-body`、`.thinking-detail .thinking-detail-text.clamped`（mask 渐隐）、`.thinking-expand-btn`、`.thinking-toggle-btn`。

## 4. 备选方案与取舍

- 用 `new Function`/`eval` 解析 edit 变更或 JS 对象参数：无必要且有安全风险；直接读取已结构化的工具参数。
- 引入 diff 库：LCS 实现约 50 行且可单测，避免新增依赖。
- 用 `myers` 或词级 diff：行级 diff 对代码修改已足够，且能覆盖大段替换的回退路径。
- 把错误自动展开做成永久强制展开：用户需要能收起；只自动展开一次，记录已处理的 callId。

## 5. 风险与边界情况

- 超大 edit 片段：LCS 表格有行数/单元上限，超出回退为删除块 + 新增块，不阻塞 UI。
- 流式/实时工具：错误结果可能来自 live overlay，`CapsuleFlow` 依赖 `toolResults`/`liveTools` 变化触发一次自动展开；持久化结果到达后不重复展开。
- 只读场景（文件 Markdown 预览等）没有 `onPreviewFile` 时不显示预览按钮。
- `write` 内容或命令很大时 `highlightSource` 超过 200k 字符自动降级为转义纯文本；`.tool-detail-pre` 仍限高滚动。
- 思考折叠状态按组件实例初始化；胶囊详情关闭后重新打开会回到折叠预览，符合“展开完整思考”按需使用的预期。
- 不修改协议/转录，旧对话直接适用。

## 6. 验证计划

- 新增 `apps/web/src/features/chat/tool-detail.test.ts`（命令/预览路径/写入内容/参数芯片/diff/CRLF/超大回退）。
- `npm run typecheck`、`npm run test`、`npm run build`。
- 临时数据目录真实浏览器验证（极简 + 普通模式）：long thinking 默认折叠/展开渐隐/收起、bash 命令高亮与参数芯片、edit diff 红删绿增、write 内容高亮、JSON 高亮、预览文件打开右侧 README、错误工具自动展开（两套模式）、复制按钮反馈、无控制台报错；测后清理临时数据。

## 7. 实施记录

- 新增：`apps/web/src/features/chat/tool-detail.ts`、`tool-detail.test.ts`、`design/2026-12-16-tool-thinking-detail-polish.md`。
- 修改：`MessageItem.tsx`、`markdown.ts`（导出 `highlightSource`）、`styles/25-tool-details.css`。
- 文档：README「工具与思考详情」段追加说明；`docs/common-components.md`、`docs/project-outline.md`、`docs/design-philosophy.md` 同步。
- 验证：typecheck 通过；37 个测试文件 / 140 项测试通过；build 通过；临时数据目录浏览器验证通过并已清理。

## 迭代记录（第二批：参数/结果 tabs 与结构化结果）

- 背景：第一批完成后，参数区与结果区仍上下堆叠、结果仍是纯文本 `<pre>`；长输出缺少「展开全部 / 仅看末尾」控制。
- 纯函数（新增 `apps/web/src/features/chat/tool-result.ts`，+ `tool-result.test.ts`）：
  - `splitDisplayLines`（CRLF 归一化、忽略单个末尾换行）与 `windowLines(lines, mode, max)`（`head` / `full` / `tail` 窗口并返回 `omittedBefore` / `omittedAfter`）。
  - `looksLikeUnifiedDiff` / `parseUnifiedDiff`：识别 `diff --git` 或 `@@`+增删行，输出 `same/add/del/hunk/meta` 行（`DiffLineKind` 扩展 `hunk`/`meta`；`\ No newline...` / `index` / `---` / `+++` 等归为 meta，前缀从 +/-/空格行剥离）。
  - `parseGrepOutput`：`path:line: snippet` 分组（兼容 Windows 盘符路径），支持 `[notice]` 页脚；`parseFileList`：`find` 每行一个路径，`No files matched` 回退文本。
  - `tableFromJson`：扁平对象数组（≤16 列，单元格格式化：字符串换行显示 `↵`、数字/布尔、嵌套对象 JSON 字符串）转为表格，否则回退 JSON 美化。
  - `detectResultView(call, resultText, isError, language)` 选择视图优先级：错误 → 文本；`read` → 带行号代码（起始行取 `args.offset`）；`grep` → 分组；`find` → 文件列表；unified diff → diff；`bash`/`shell`/`exec`/`terminal`/`bg_task(output)` → 终端；JSON → 表格或美化 JSON；其余 → 文本。
- 组件（新增 `apps/web/src/features/chat/ToolResultView.tsx`）：
  - `ToolDiffBlock` 移到此文件导出（供参数 diff 与结果 diff 共用），增加 hunk/meta 行渲染。
  - `ToolResultView` 按 `ResultView` 渲染：`TerminalOutput`（stderr 标记行 + 红色 stderr 文本 + `[timed out]`/`[aborted]` 警告色）、`ToolDiffBlock`、`json` 高亮、`ResultTableView`、`ToolResultView` 内的 `GrepResultView`（按文件分组、路径与命中行可点击调用 `onPreviewFile`、note 提示）、`FilesResultView`（可点击路径列表）、带行号语法高亮的代码视图（复用 `FilePreviewBody` 的 `splitHighlightedLines` 与 `highlightSource`）。
  - 长输出控制：默认仅显示前 12 行（或 900 字符阈值 / 表格 12 行）并显示「还有 N 行未显示 · 共 M 行」；`ResultFooter` 提供「展开全部」（完整内容限高 240px 内滚动，页脚显示「共 N 行」）、「仅看末尾」（后 12 行，显示「已省略前 N 行 · 共 M 行」）、「显示开头」；复制按钮始终复制完整结果。
- `MessageItem.tsx` 的 `ToolDetailSections`：结果存在时改为 `参数 / 结果`（失败为 `错误` 红色 tab）分栏切换，tab 上显示参数类型 / `N 行 · M 字`，右侧单个复制按钮复制当前 tab 内容；运行中（暂无结果）保持单栏参数视图。失败结果出现时自动切到结果 tab（`useEffect([result?.isError])`）。`read` 结果按 `previewableToolPath` 计算语法语言传入 `ToolResultView`。
- 样式（`styles/25-tool-details.css`）：`.tool-detail-tabs` / `.tool-detail-tab(.active/.err)` / `.tool-detail-tab-meta` / `.tool-detail-pane`、`.tool-result-view/footer/footnote/more/note`、`.tool-terminal*`、`.tool-result-code*`/`.tool-result-ln`、`.tool-result-table*`（表头 sticky、斑马纹、数字列右对齐等宽）、`.tool-grep*`、`.tool-result-file(s)`、`.tool-diff-line.hunk/.meta`。
- 验证：`tool-result.test.ts` 新增 9 项用例；typecheck 通过；38 个测试文件 / 149 项测试通过；build 通过；临时数据目录真实浏览器验证（极简 + 普通模式）：错误结果自动展开并定位到红色错误 tab、bash 长输出默认 12 行 + 展开全部/仅看末尾/显示开头、stderr 标记与着色、read 行号从 offset 12 开始且语法高亮、grep 分组且点击命中打开右侧 MessageItem.tsx、find 文件列表、JSON 美化高亮、对象数组表格（6 个数字单元格右对齐）、unified diff 行类型与配色、参数 tab 切换，控制台无报错；测后清理临时服务与数据。

## 迭代记录（第三批：动效与打磨）

- 思考轻量 Markdown：
  - 新增纯函数 `features/chat/thinking-markdown.ts`（+ `thinking-markdown.test.ts`）：`parseThinkingBlocks` 支持段落、标题（1–4 级）、无序/有序列表（含缩进深度 0–3）、围栏代码块（未闭合围栏在流式时保持代码块）、引用、分隔线；`parseThinkingInline` 支持行内代码、`**bold**`/`__bold__`、`~~strike~~`、`*italic*`，保留未匹配标记与 `snake_case`。
  - 新增 `features/chat/ThinkingMarkdown.tsx`：`ThinkingMarkdown` 将块/内联渲染为 `.thinking-md*` 轻量排版（思考卡片内联代码淡紫底、引用/代码块紫色左边线、列表标记紫色）；`LiveThinkingText` 用于普通模式实时思考：同样轻量 Markdown 渲染 + **流式尾部跟随**（内容增长时若用户停在底部 24px 内自动滚到底部；用户上滚后暂停跟随并显示悬浮「回到底部」按钮，点击回底并恢复跟随；滚动容器可聚焦）。
  - `ThinkingDetail` 与 `ChatView` 实时思考（`LiveBlock` meta 增加行数）接入上述组件；`ThinkingDetail` 折叠/展开、渐隐遮罩逻辑不变。
- 动效与耗时防抖：
  - `styles/25-tool-details.css`：`.tool-status.ok svg` 与 `.capsule.toolcall.ok .capsule-status svg` 应用 `status-pop`（0.28s 回弹缩放）；错误状态 `status-shake` 轻微水平抖动；`prefers-reduced-motion: reduce` 下禁用这些动画与复制对勾动画。
  - `.tool-duration`、`.capsule-duration` 增加 `font-variant-numeric: tabular-nums`，状态耗时 chip 增加颜色/背景过渡，避免实时数字跳动/最终耗时切换时宽度抖动；`.capsule-duration` 同步等宽数字。
- 键盘 / 无障碍 / 窄屏：
  - `BlockCard` 头部按钮补 `aria-expanded`；`ToolDetailSections` tab 支持 `role="tab"` + roving `tabIndex`（选中 0 其他 -1）+ 左右方向键切换并移动焦点（`onTabKeyDown`）；参数/结果/错误/思考复制按钮、预览文件按钮补 `aria-label`；折叠思考展开按钮 `aria-expanded={false}`。
  - `ToolDiffBlock`、`ToolTerminal`、`ToolResultView` 的代码/表格滚动区域补 `tabIndex={0}` 与 `role`/`aria-label`（终端输出、结果表格、代码结果）；长思考展开后的滚动文本 `tabIndex={0}`；`.thinking-md-code` 同样可聚焦。
  - 新增所有详情控件与滚动区的 `:focus-visible` 强调色 outline；`@media (max-width: 640px)` 下压缩状态行/预览按钮/表格单元格间距与 footer 间距。
- 验证：`thinking-markdown.test.ts` 3 项用例通过；typecheck 通过；build 通过；临时数据目录浏览器验证（普通模式）：长思考 Markdown 标题/列表（含子项）/引用/代码块/行内代码/加粗/删除线渲染正确，默认折叠、展开后渐隐遮罩与「展开完整思考」正常，展开后可聚焦滚动与收起；标签页 ArrowLeft 左右键切换生效（结果 → 参数）、roving tabindex 正确、状态图标动画名 `status-pop`、耗时 `tabular-nums`、复制按钮 aria-label 正确，控制台无报错；测后清理临时服务与数据。
- 说明：验证期间工作区存在并行改动（`features/acp/*`），全量 vitest 中 `apps/web/src/features/acp/acp-format.test.ts` 的 `safeJson("abcdef", 3)` 断言失败与本轮改动无关，未修改该文件；本轮相关 6 个测试文件 / 38 项测试全部通过。
- 补充（胶囊模式思考详情对齐普通模式）：极简模式展开的思考卡片原先使用 `.capsule-body` 黑色 code-bg 与纯文字标题，和普通模式 `BlockCard` 卡片样式不一致；现改为复用同一套卡片结构（`capsule-body thinking-card block-card open`）：头部为可点击收起的 `block-head`（feather 图标 + 「思考过程」+ `N 字 · M 行` + 旋转 chevron，`aria-expanded=true`），主体为 `block-body detail-body` 包裹 `ThinkingDetail`。CSS 在 `25-tool-details.css` 将 `.capsule-body.thinking-card` 覆盖为 `padding:0; max-height:none; overflow:hidden; border-radius:10px; background:var(--glow-03)`，正文高度统一 240px（`.clamped` 规则仍随后生效）；`38-no-nested-scrollbars.css` 拆分 `.tool-detail-card`（`overflow:visible`）与 `.thinking-card`（`overflow:hidden` 保持圆角裁切）。已用真实运行中的应用在极简模式下验证展开卡片与普通模式/参考图一致，点击标题栏可收起，浏览器控制台无报错。
