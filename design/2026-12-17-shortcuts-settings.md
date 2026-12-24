# 快捷键设置（设置 → 快捷键）与运行中对话切换

- 日期：2026-12-17
- 状态：已实现
- 涉及层：protocol / server / web / docs

## 1. 背景与目标

用户同时在多个对话中运行 Agent（包括主对话与独立 ACP 对话），希望不离开键盘就能在这些**正在运行的对话**之间来回切换：

- 默认 `Ctrl+↓` 切到下一个运行中对话，`Ctrl+↑` 切到上一个；到达两端循环。
- 当前不在运行中对话时：`Ctrl+↓` 进入第一个运行中对话，`Ctrl+↑` 进入最后一个。
- 与侧栏顺序一致（ACP 独立对话在前，随后按项目分组与组内顺序）；跳过已归档项目/对话，保留「其他」分组（已移除项目下的对话）。
- 在设置弹窗新增「快捷键」分类，可查看、重新录制、清除或恢复默认快捷键；这是一个**通用的快捷键存储与匹配机制**，以后新增快捷键只需登记动作 id、默认绑定、前端动作定义与处理函数。

## 2. 不做什么（范围边界）

- 不纳入子代理（嵌套在父对话下，不是顶层对话）与只读 ACP 任务（不能在主区继续对话）；只包含主对话与独立 ACP 对话。
- 不提供按应用/按场景分组的上下文快捷键系统（如「仅在编辑器内生效」）；当前均为全局动作，只做输入控件/弹窗/终端避让。
- 不覆盖浏览器/操作系统保留且无法被页面拦截的组合（`Ctrl+W/T/N/L`、`Ctrl+Tab`、`F5`、`F11/F12`、`Alt+F4` 等），录制时直接提示并拒绝。
- 不改引擎八端口、不新增 WS 事件通道、不新增独立服务端模块：复用 `settings.json`、`SettingsView`、`SettingsPatchInput` 与现有对话/Acp 列表轮询。

## 3. 方案

### 数据与协议（`packages/protocol`）

- 快捷键用规范化字符串表示（修饰键固定顺序 `Ctrl+Alt+Shift+Meta`，键名大写化/标准化，如 `Ctrl+ArrowUp`、`Ctrl+Shift+K`）；`null` 表示该动作未绑定（禁用）。
- 新增：
  - `SHORTCUT_ACTION_IDS = ["conversation.previousRunning", "conversation.nextRunning"]`、`ShortcutActionId`；
  - `ShortcutSettings { bindings: Record<ShortcutActionId, string | null> }`、`DEFAULT_SHORTCUT_SETTINGS`；
  - 通用纯函数 `parseShortcutChord` / `normalizeShortcutChord` / `normalizeShortcutKey` / `formatShortcutChord`：解析、校验并规范化组合键；普通键必须带 `Ctrl/Alt/Meta` 修饰键（`Shift` 单独不算），功能键 `F1–F12` 可单独使用；
  - `normalizeShortcutSettings(value)`：旧 `settings.json` 没有该字段时补齐默认绑定；`null`/空串保留为未绑定；非法字符串回退默认值；
  - 输入类型 `ShortcutSettingsInput`（Zod），`SettingsView.shortcuts` 返回完整设置，`SettingsPatchInput.shortcuts` 可选（旧客户端不传时服务端保留原值）。

### 服务端（`apps/server/src/modules/settings`）

- `StoredSettings` 增加 `shortcuts: ShortcutSettings`；`defaults()` / `get()` / `update()` 均走 `normalizeShortcutSettings`，`/api/settings` 的 GET/PATCH 响应带 `shortcuts`；仍保存在 `data/settings.json`，与其他设置共用防抖自动保存与「已保存」状态。

### 前端快捷键模块（`apps/web/src/shortcuts.ts`）

- 持久化偏好镜像：`applyShortcutSettings` / `getShortcutSettings` / `loadShortcutSettings`（与 `sound.ts` 同一模式，`App` 启动加载，`SettingsModal` 加载/修改时同步更新内存，全局键盘监听每次按键读取最新绑定）。
- 动作定义表 `SHORTCUT_ACTIONS`（id / 分组 / 中文名 / 说明 / 图标），设置面板与冲突提示共用。
- 键盘事件桥接：`shortcutChordFromEvent(event)` 把 `KeyboardEvent` 归一化为规范字符串；`eventMatchesShortcutChord` 要求修饰键精确匹配；`matchShortcutAction(settings, event)` 返回命中的第一个动作（`null` 绑定跳过）。
- 展示：`shortcutChordTokens(chord)` 输出键帽标签（`Ctrl`、`↑`、`↓`、`⇧` 文案 `Shift`、`Plus` 显示 `+` 等）。
- 校验：`reservedShortcutReason(chord)` 拒绝浏览器/系统保留组合并给出中文原因。
- 上下文避让：`classifyShortcutTarget` + `shortcutsAllowedInContext` 纯函数判定是否处理按键——设置弹窗/其它弹窗、下拉菜单、右键菜单、终端内不抢占；文本框/输入框/编辑器默认不抢占，但对话输入框（主对话富文本输入框、ACP 对话输入框、子代理追问输入框）中允许切换，保留未发送草稿；IME 组词期间忽略；长按重复事件只拦截不重复切换。

### 运行中对话收集与切换（`apps/web/src/running-conversations.ts` + `App.tsx`）

- 纯函数 `collectRunningConversationTargets`：
  - 主对话：`!archivedAt`，且 `running === true`（服务端 `ChatRuntime.isBusy`）或当前对话正在流式生成（`activeStreaming`）；按侧栏项目顺序 + 项目内对话顺序收集，已归档项目隐藏其对话（与侧栏一致），已移除项目下的对话进入「其他」分组。
  - 独立 ACP 对话：`status` 为 `running` 或 `queued`；排在主对话之前（与侧栏顶部 ACP 分组一致）。
- 纯函数 `pickRunningSwitchTarget(targets, current, direction)`：当前在列表内则循环取上/下一个；不在列表内则上一个取末尾、下一个取开头；只剩当前一个或列表为空时返回 `null`（不拦截按键，不弹无意义提示）。
- `App.tsx` 全局捕获阶段 `keydown`：命中绑定动作后执行切换（ACP 目标调用 `openAcpChat`，主对话调用 `selectConversation`），仅在实际切换时 `preventDefault` + `stopPropagation`。
- 独立 ACP 列表轮询抽取为共享外部 store（`features/acp/acp-list-store.ts`）：`useAcpLists` / `refreshAcpLists`，首次订阅时启动轮询并监听 `ACP_CHANGED_EVENT`，最后一个订阅者离开时停止；`AcpSidebarSection` 改为消费该 store（不再自带轮询/事件监听），`App` 也通过它拿到运行中的 ACP 对话，避免重复请求，侧栏折叠时快捷键仍可用。数据未变化时不触发 React 重渲染。

### 设置界面（`components/settings/ShortcutsPanel.tsx` + `SettingsModal.tsx`）

- 设置导航「扩展与运维」增加「快捷键」（图标 `keyboard`，`Icon.tsx` 映射 Lucide `Keyboard`）。
- 面板顶部显示已启用数量与说明；分组「对话切换」列出动作行：图标、中文名、说明、自定义/未绑定徽标、键帽式快捷键录制按钮、清除（`×`）与恢复默认（`rotate-ccw`）按钮；分组头「恢复全部默认」。
- 录制交互：点击键帽进入录制态（聚焦并显示「请按下新的快捷键…」），按下组合键即校验并保存，`Esc` 取消，失焦取消；修饰键单按忽略；无有效修饰键、被其它动作占用、浏览器保留组合均在行内给出原因并保持录制态。相同组合不会保存为冲突绑定。
- 自动保存接入 `SettingsModal` 的 payload / 650ms 防抖 PATCH；修改时调用 `applyShortcutSettings` 立即生效；支持设置弹窗搜索过滤（动作名、说明、id、键帽）。
- 样式添加在 `styles/31-settings-extras.css`（`.shortcut-*`，全部走主题 token，含 `prefers-reduced-motion` 降级与窄屏换行）。

### 对 `docs/design-philosophy.md` 原则的影响

- 不改引擎与依赖方向；不新增服务端模块/WS 事件；继续「设置统一在设置弹窗维护、服务端 JSON 持久化」。
- 快捷键设置由 `packages/protocol` 的通用 chord 解析与绑定归一化支撑，后续新增动作只需扩展 `SHORTCUT_ACTION_IDS` / 默认绑定 / `SHORTCUT_ACTIONS` 与 `App.tsx` 的动作分发。
- ACP 列表轮询改为独立特性内部的共享 store，`features/acp/` 仍不依赖聊天组件、`api.ts`、`ws.ts`、`@app/protocol` 或 `Icon.tsx`；`App.tsx` 仅引用其 `useAcpLists` hook 获取运行中对话。

## 4. 备选方案与取舍

- **把快捷键存 localStorage**：实现简单，但与设置弹窗自动保存体系割裂、换浏览器丢失；选择与声音设置一样存服务端 `settings.json`。
- **在 `Sidebar` 里监听快捷键**：侧栏折叠时无法工作，且切换逻辑依赖侧栏本地筛选/折叠状态；改在 `App` 层收集与分发。
- **只切换主对话**：实现最省，但独立 ACP 对话也在侧栏显示为运行中，用户无法用快捷键回到它们；通过共享 ACP 列表 store 一并纳入。
- **用多绑定数组允许冲突/一键多动作**：当前动作少，冲突会导致行为不确定；选择每个动作单一绑定 + 录制时检测冲突。
- **用 MRU 栈包含刚结束的对话**：用户需求限定「正在运行」，且 MRU 会让「上一个/下一个」顺序不可预测；严格按侧栏顺序循环。

## 5. 风险与边界情况

- **轮询延迟**：非当前主对话的 `running` 依赖 3s 对话列表轮询，ACP 依赖 2.5s 列表轮询 / 变更事件；当前对话流式状态立即生效；刚结束的对话可能短暂仍可被选中，切换后即正常视图。
- **用户手改 `settings.json`**：非法组合回退默认，`null` 保留禁用；重复绑定由 `matchShortcutAction` 按动作顺序取第一个（UI 录制不会产生重复）。
- **浏览器/系统保留键**：页面无法可靠拦截，录制时阻止；默认 `Ctrl+↑/↓` 不做保留。
- **输入法组词 / 长按重复**：IME 期间不处理；`event.repeat` 命中时只阻止默认不连续切换。
- **未发送草稿**：切换对话仅取消 ChatView 当前订阅/隐藏，输入框草稿状态保留在当前挂载的 ChatView 中；ACP 对话切换会按既有逻辑卸载/重建各自输入框。
- **ACP 事件循环**：store 使用 generation + AbortController，手动刷新/变更事件中止旧请求并立即重拉，避免并发旧响应覆盖新结果；最后一个订阅者离开时停止定时器与请求。
- **多标签页**：每个页面各自加载并使用服务端设置；其它已打开页面在再次打开/刷新设置前沿用启动时加载的绑定。

## 6. 验证计划

- `npm run typecheck`；`npm run test`（新增 `shortcuts.test.ts`、`running-conversations.test.ts`、`SettingsService keyboard shortcuts` 测试）；`npm run build`。
- 浏览器端到端：打开设置 → 快捷键，确认导航项、两行动作、键帽显示；录制新组合、冲突提示、无修饰键提示、浏览器保留键提示、Esc 取消、清除、恢复默认；刷新/重开设置确认持久化到服务端 `settings.json`；在有多个运行中对话时用 `Ctrl+↑/↓` 循环切换（含独立 ACP 对话），验证单对话/无运行对话时不拦截、输入框内可用、设置弹窗/终端内不触发。
- 清理测试产生的对话/设置数据，确认未误改用户已有数据。

## 7. 实施记录（实现后补充）

- 已按上述方案落地：
  - `packages/protocol/src/index.ts`：快捷键动作 id、`ShortcutSettings`、默认值、chord 解析/规范化/格式化函数、`normalizeShortcutSettings`、Zod 输入；`SettingsView.shortcuts`、`SettingsPatchInput.shortcuts`。
  - `apps/server/src/modules/settings/{service,service.test,routes}.ts`：读写、默认值、旧数据归一化、测试；`apps/server/src/modules/prompts/assemble.test.ts` 补齐 `StoredSettings.shortcuts`。
  - `apps/web/src/shortcuts.ts` + `shortcuts.test.ts`：内存设置镜像、动作定义、事件匹配、键帽 tokens、保留键校验、上下文避让纯函数。
  - `apps/web/src/running-conversations.ts` + `running-conversations.test.ts`：运行中对话收集与循环选择纯函数。
  - `apps/web/src/features/acp/acp-list-store.ts`、`AcpSidebarSection.tsx`：共享 ACP 任务/对话列表轮询 store。
  - `apps/web/src/App.tsx`：启动加载快捷键设置、全局快捷键监听与切换执行、订阅共享 ACP 列表。
  - `apps/web/src/components/settings/ShortcutsPanel.tsx`、`SettingsModal.tsx`、`components/Icon.tsx`、`styles/31-settings-extras.css`：设置导航「快捷键」、录制/清除/恢复 UI、自动保存接线、图标与样式。
  - 文档：`README.md`、`docs/common-components.md`、`docs/project-outline.md`、`docs/design-philosophy.md` 同步更新。
- 与设计一致，无遗留待办。
