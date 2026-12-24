# 输入框斜杠命令 / @ 引用 / 历史命令

- 日期：2026-12-17
- 状态：已实现
- 涉及层：web / docs

## 1. 背景与目标

参考原 pi-web-ui 输入框，为 app 的 contenteditable 富输入框补齐三类能力，并把扩展面做成可注册机制：

- `/` 斜杠命令：输入 `/` 或 `/前缀` 弹出可筛选命令菜单，↑↓ 选择、Enter/Tab 确认、Esc 关闭；提交时由注册的命令处理，不再把已知命令发给模型。
- `@` 引用：输入 `@` 或 `@查询` 搜索工作区文件/文件夹，选中后把查询文本替换成原子 `ComposerRef` token（与文件列表引用、上传引用同一套数据）；支持在文本中间插入并保留前后文字。
- 历史命令：↑/↓ 在光标位于首行/末行时翻阅已提交内容，记录**文字 + 引用**（按工作区持久化在服务端 `data/prompt-history.json`，不使用浏览器存储），支持草稿暂存与 Esc 恢复；回到最新一条后再按 ↓ 或 Esc 恢复进入历史前的草稿。

可扩展性要求：

- 斜杠命令通过 `registerSlashCommand()` 注册（返回注销函数），命令定义只依赖 `SlashCommandContext.actions`（新建对话/重命名/切换模型/思考强度/权限/复制上一条回复/帮助），不直接耦合 React 组件。
- `@` 通过 `registerMentionProvider()` 注册异步/同步 provider（id、标签、order、search(query, { workspace })），`searchMentions()` 并行 fan-out、按 provider 顺序合并、忽略单个失败 provider，支持多个命中项（文件、目录或未来其他实体）。
- 内置扩展在 `ensureBuiltinComposerExtensions()` 中幂等注册，调用方无需知道具体命令/文件 provider 的实现。

## 2. 范围边界

- 只接入主对话 `ChatView` 富输入框；`SubagentConversation` 的 textarea、ACP 独立输入框保持现状，不引入跨模块依赖。
- `@` 文件搜索复用已有 `/api/workspaces/:id/fs/list` 与 `/fs/search`；历史命令存服务端 `data/prompt-history.json`（新增 `/api/prompt-history` GET/POST/DELETE，按工作区隔离，避免跨项目引用失效），前端不使用 localStorage/sessionStorage 等浏览器存储。
- 不改变消息协议/转录格式：引用仍按 `@path` / `@dir/` / `@path#L3-L5` 文本发送。
- 未知斜杠命令不发给模型：提示「未知命令」并保留输入，便于修改。

## 3. 方案

- **纯解析/过滤** `features/chat/composer-triggers.ts`：`detectComposerTrigger(text, caret)` 识别整段 `/query` 斜杠触发或 `@query` 边界触发；`parseSlashInvocation()` 解析 `/name args`；`filterSlashCommands()` 做前缀/分段前缀/包含/子序列评分过滤。
- **注册表** `features/chat/composer-registry.ts`：`registerSlashCommand / getSlashCommand / listSlashCommands`、`registerMentionProvider / listMentionProviders / searchMentions` 与相关类型；重复注册按名称/id 替换，注销函数仅移除自己注册的那一份。
- **内置扩展** `features/chat/composer-builtins.ts`：
  - 命令：`/help`（命令帮助弹窗）、`/new`（新建空白对话）、`/rename <标题>`、`/model <模型名或 ID>`、`/thinking <强度>`、`/permission <full|workspace|readonly>`、`/copy`（复制上一条助手回复）；全部带中文说明、参数提示与来源徽标。
  - `@` provider `app.files`：空查询列工作区根目录，非空查询递归搜索工作区内的文件/目录（限 20 项），生成 `ComposerRef`（相对路径）并用 `folder`/`file-text` 图标区分。
- **历史命令**：协议 `PromptHistoryEntry { text, refs, ts }` / `PromptHistoryAppendInput`（`packages/protocol`）；服务端 `modules/prompt-history/` 的 `PromptHistoryService` 用 `JsonFile` 原子写 `data/prompt-history.json`（按 workspaceId / global 分组，`normalizePromptHistory / appendPromptHistory` 连续重复跳过、上限 100、refs 规范化），路由 `GET/POST/DELETE /api/prompt-history`。前端 `features/chat/prompt-history.ts` 只做 API 封装（`fetchPromptHistory / recordPromptHistory / clearPromptHistory`）+ `cloneComposerRefs`，**不再读写 localStorage**；`ChatView` 在工作区切换时向服务端拉取到 `promptHistoryRef`，发送成功后 `recordPromptHistory` 并刷新缓存，Enter 翻阅时直接读内存缓存。与「原项目」一致采用草稿暂存 + ↑↓ 翻阅 + Esc 撤销，但改为服务端按工作区持久化并记录引用。
- **DOM 辅助** `features/chat/composer-refs.ts`：新增 `caretOffsetInEditor()`（序列化光标前的编辑器内容）、`replaceEditorRange()`（按序列化偏移定位 Range，删除 `@query` 后插入 atomic token 或文本并摆放光标）；`restoreEditor()` 按 token 首次出现位置排序并去重，保证历史/失败恢复时多个引用顺序正确。
- **UI** `features/chat/ComposerMenu.tsx` + `styles/07-composer.css`：浮层位于 `.inputbar-inner` 顶部上方（`bottom: calc(100% + 6px)`），不占布局空间；显示标题/按键提示/Esc、来源徽标、描述与参数 hint、活动项自动滚动到可见；鼠标 `onMouseDown` 阻止编辑器失焦，点击选择。
- **ChatView 接入**：
  - `syncEditor()` 更新文本后调用 `refreshCompletions(text, caret)`，`@` 查询 90ms 防抖并带请求序号防止过期结果覆盖；`onBlur` 关闭菜单，点击 token 预览时关闭菜单。
  - `onKeyDown` 优先处理菜单（↑↓/Enter/Tab/Esc），再处理历史（仅首行 ↑、末行 ↓、无修饰键、IME 组合输入忽略），最后处理 Enter 发送 / Shift+Enter 换行。
  - `send()` 优先解析并执行斜杠命令（`false` 表示保留输入，其他消费输入、清空编辑器与引用并记录历史）；普通发送在流式 steer/queue 与新建对话两条路径成功后都 `recordHistory(text, historyRefs)`（服务端 `/api/prompt-history`）。
  - `acceptComposerMenu()`：斜杠命令替换为 `/name ` 并聚焦；`@` 条目用 `replaceEditorRange()` 替换 `@query` 为原子 token（并更新 `refs`/标签行/plainText）或纯文本兜底。
  - `/help` 复用 `Modal` 展示所有已注册命令与操作提示；`App.tsx` 新增 `onNewConversation={newChat}` 供 `/new` 使用。
- **全局键入聚焦输入框 / ↑↓ 历史**：`features/chat/composer-focus-capture.ts` 的 `resolveComposerCapture(ctx)` 纯函数判定：无修饰键可打印字符 → `insert`（输入框与主页面搜索框可被重定向，其他输入控件/编辑器/IME/快捷键不抢占）；无修饰键 ↑/↓ 且未聚焦可编辑控件 → `history-older` / `history-newer`。`ChatView` 在 window 捕获阶段注册 keydown，仅在主对话 `.chat` 可见且无 `.modal-backdrop` / `[role=dialog]` / `.dropdown-menu` / `.context-menu` 时生效；命中 `insert` 时 `insertTextAtCaret + syncEditor` 聚焦并写入（`/`、`@` 继续弹出补全菜单）；命中 `focus`（IME 起始键）时仅 `editor.focus() + focusEditorEnd()`、不阻止默认行为，让中文输入法在输入框内开始组词；命中历史时调用 `navigateHistory` 替换历史与引用，无历史/未命中时仅 `focusEditorEnd` 聚焦。`Sidebar` 搜索对话与 `RightFilesPanel` 搜索文件输入框标记 `data-search-input` 以便重定向；重命名、文件内联新建、设置弹窗、终端等保留原生输入。

## 4. 备选方案与取舍

- **只存 localStorage**：用户要求历史命令不使用浏览器存储，改为服务端 JSON 持久化（`data/prompt-history.json`），前端刷新/重启服务后仍可恢复，且不占用/依赖浏览器存储。
- **`@` 直接在 contenteditable 上按纯文本插入**：会丢失引用原子性、顶部标签和点击预览；因此走 `ComposerRef` token 与 `replaceEditorRange`。
- **让每个命令直接闭包调用 ChatView**：命令难以在其它入口/插件复用；改为 ctx.actions 注入。
- **菜单用 `contenteditable` 内联块**：会进入编辑器文本影响序列化；改用 inputbar 上方绝对定位浮层。

## 5. 风险与边界

- IME 组合输入期间不拦截方向键/Enter/菜单，避免中文输入法提交被截断。
- 多行输入时只有光标在首行才触发 ↑ 历史、末行才触发 ↓ 历史；在中间行保持原生光标移动。
- `@` 触发要求前一个字符不是字母数字下划线/@，避免邮箱/路径误触发；查询遇空白结束。
- 历史条目引用按工作区隔离；切换工作区/对话重置翻阅索引与草稿，不丢失编辑器当前内容；服务端不可达时历史为空但不影响输入/发送。
- 菜单加载中拦截 Enter/Tab/方向键，避免把还带 `@query` 的半成品发给模型。

## 6. 验证

- 单元测试：`composer-triggers.test.ts`（斜杠/@ 触发、边界、解析、过滤排序）、`composer-registry.test.ts`（注册/替换/注销、providers 顺序与失败容错）、`composer-focus-capture.test.ts`（全局键入/方向键归属、搜索框重定向、不抢占其他输入与快捷键/IME）、服务端 `modules/prompt-history/service.test.ts`（记录文字+引用、去重、上限、归一化、`data/prompt-history.json` 按工作区持久化/清除）。
- `npm run typecheck`、`npm test`、`npm run build`。
- 真实浏览器验证：输入 `/` 弹出 7 个内置命令、`/he` 过滤、Enter 接受为 `/help `、再 Enter 打开命令帮助弹窗；`@ser` 出现工作区搜索结果、↑↓ 选择并插入目录/文件 token（含在文本中间插入保留后续文字）；`/thinking high` 执行并更新输入框思考芯片；服务端 `/api/prompt-history` 写入/读取与 `data/prompt-history.json` 持久化，浏览器 localStorage/sessionStorage 不出现历史键，↑↓ 可恢复文字与引用 token 并恢复草稿；主页面 body/搜索框键入字符自动聚焦输入框并写入（`/` 触发命令菜单），未聚焦可编辑控件时 ↑/↓ 自动聚焦输入框并恢复历史引用。
