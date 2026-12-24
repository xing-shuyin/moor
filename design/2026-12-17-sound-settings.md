# 声音设置（通知提示音）

- 日期：2026-12-17
- 状态：已实现
- 涉及层：protocol / server / web / docs

## 1. 背景与目标

App 的工作流里有很多需要用户回来处理或知晓的时刻：对话跑完、模型发起结构化提问、出现审批卡片、回合报错、回合被停止。用户经常在等模型执行时切到别的窗口，希望有声音提醒。

目标：在设置弹窗新增「声音」分类，可：

- 打开/关闭全部提示音，调节全局音量；
- 对 **对话结束 / 问卷 / 审批 / 出现错误 / 停止** 五类事件分别开关，并为每类事件选择不同的提示音预设；
- 逐项试听、一键恢复默认；
- 设置自动保存（随设置弹窗现有自动保存）；主对话与独立 ACP 对话都能触发对应提示音。

## 2. 不做什么（范围边界）

- **不做自定义音频文件上传/路径选择**：提示音用 Web Audio 本地合成，不引入音频资源、上传链路、CORS 或格式兼容问题。
- 不做系统级桌面通知（Notification API / 托盘）：本次只在 App 页面内播放提示音。
- 不为每个事件做独立音量和独立静音时段：全局音量 + 每事件开关/预设已足够。
- 不给「模型重试 `model_retry`」或普通 toast 错误配声音（避免重试/瞬时错误刷屏）；子代理/定时任务不单独设事件，等其触发的主对话回合结束时按对话结束/错误提示。
- 不改引擎、不新增 WS 事件通道、不新增独立服务端模块：复用现有 `settings.json` / `SettingsView` / `SettingsPatchInput` 和现有 WS 事件/轮询状态。

## 3. 方案

### 数据与协议（`packages/protocol`）

- 新增共享常量与类型：`SOUND_EVENT_IDS`（`turnEnd | question | approval | error | aborted`）、`SOUND_PRESET_IDS`（`chime | ding | rise | pulse | alert | drop`）、`SoundEventSetting { enabled, preset }`、`SoundSettings { enabled, volume, events }`、`DEFAULT_SOUND_SETTINGS`。
- `normalizeSoundSettings(value)`：补齐旧 `settings.json` 缺失字段、限制音量到 `0..1`（两位小数）、识别未知预设并回退该事件的默认预设。
- `SettingsView.sounds` 返回完整声音设置；`SettingsPatchInput.sounds` 可选（旧客户端不传时服务端保留原值），Zod `SoundSettingsInput` 校验结构与范围。

### 服务端（`apps/server/src/modules/settings`）

- `StoredSettings` 增加 `sounds: SoundSettings`，`defaults()` / `get()` / `update()` 全部走 `normalizeSoundSettings`，旧数据无需迁移。
- `GET /api/settings` 与 `PATCH /api/settings` 响应带 `sounds`；仍保存在 `data/settings.json`，与其他设置共用防抖自动保存与「已保存」状态。

### 前端播放与事件接线（`apps/web/src/sound.ts`）

- 模块级单例保存当前 `SoundSettings`（`applySoundSettings` / `loadSoundSettings` / `playSoundEvent` / `playSoundPreset`），任何组件可直接 `playSoundEvent(事件 id)`，无需逐层传 props；`App` 启动时 `installSoundUnlock()`（首次 pointerdown / keydown 创建并 resume 共享 `AudioContext`，规避浏览器自动播放限制）并 `loadSoundSettings()`。
- 6 个预设各为一组振荡器包络音（正弦/三角波 + 指数衰减包络），`playSoundPreset` 按 `volume` 缩放峰值增益，失败静默降级（无 AudioContext / 音频被禁用都不影响主流程）。
- `soundEventForTurnEnd({ aborted, error })` 纯函数：`aborted` → 停止；否则 `error` → 出现错误；否则对话结束。已被用户停止优先于错误。
- 触发点：
  - **主对话**（`features/chat/ChatView.tsx`）：WS `turn_end` → 按上述纯函数播放；WS `interaction` 且 `status === "pending"` 时按 `kind` 播放问卷/审批（用 `conversationId:interactionId` 记忆已提示的待决交互，重复投递不重复响）。
  - **独立 ACP 对话**（`features/acp/AcpChatView.tsx`）：轮询/变更响应更新 `chat` 时对比上一快照：新增 `pending` 审批 → 审批；运行中回合收敛到终态 → `done` 对话结束、`error` 出现错误、`cancelled` 停止；首个快照只做基线，打开旧对话不会为历史事件补响。
- 不播放的时机：打开已有待决交互/已有审批的对话、历史 `turn_end` 回放、`model_retry`、音量/总开关/事件开关/对应事件关闭。

### 前端设置界面（`components/settings/SoundPanel.tsx` + `SettingsModal.tsx`）

- 设置导航「扩展与运维」增加「声音」（图标 `volume`，`Icon.tsx` 增加 `Volume2`/`VolumeX` 映射）。
- 面板分组：总开关（启用提示音 switch、音量滑杆 0–100% + 数值 + 试听按钮）；提示事件（每行：事件图标/名称/状态徽标/说明 + 预设下拉（复用 `Dropdown`，`.dropdown-item` 选项带说明与选中勾）+ 试听图标按钮 + 独立开关）；分组头「恢复默认」。
- 每个事件选预设/点试听时立即 `playSoundPreset(preset, sounds.volume)`；选择预设后自动试听。改动通过 `handleSoundsChange` 同步更新 `SettingsModal` 状态与 `sound.ts` 内存设置，并由现有 650ms 防抖 PATCH 自动保存。
- 支持设置弹窗搜索过滤（关键词覆盖提示音/音量/总开关/试听/各事件名与说明）。
- 样式加在 `styles/31-settings-extras.css`（`.sound-*`，全部使用主题 token；音量滑杆在 WebKit 与 Firefox 下都有进度轨道与前景轨道；窄屏事件行自动换行）。

### 对 `docs/design-philosophy.md` 原则的影响

- 不改引擎八端口与零依赖；不新增服务端模块/事件通道；继续「页面状态 props + api.ts + ws.ts」和「设置统一在设置弹窗维护、服务端 JSON 持久化」。
- ACP 独立对话只新增 `../../sound` 这一全局 UI 提示音工具引用，不引入 `features/chat/*`、`api.ts`、`ws.ts`、`@app/protocol`、`Icon.tsx` 的耦合。

## 4. 备选方案与取舍

- **localStorage 存声音偏好**：改动不需要协议/服务端，但会与设置弹窗自动保存状态割裂、且换浏览器不保留；选择跟随现有设置体系存 `settings.json`。
- **在 App 的全局 WS 监听里触发声音**：会覆盖所有已订阅对话（包括当前不可见的旧对话），且拿不到 ChatView 内部「当前对话」语义；改为在 `ChatView`（主对话）与 `AcpChatView`（独立 ACP 对话轮询）各自触发，语义明确。
- **打包 wav/mp3 音频资源**：增加静态资源与加载失败点；用 Web Audio 合成零资源、体积为零且各预设易区分。
- **每事件可上传自定义音频**：需要上传、格式校验、播放失败处理，超出本次需求；当前预设已可通过选择 + 试听满足「设置提示音」。

## 5. 风险与边界情况

- **浏览器自动播放策略**：任何播放前若用户尚未交互，`AudioContext` 处于 `suspended`，`resume()` 可能被拒；`installSoundUnlock` 在首次交互时解锁，`playSoundPreset` 再尝试 `resume()`，失败则静默忽略。UI 说明中提示先点击/按键一次。
- **旧数据兼容**：`settings.json` 没有 `sounds` 或字段不全时 `normalizeSoundSettings` 回退默认值并补齐；PATCH 不带 `sounds` 不改动原有偏好。
- **重复声音**：主对话待决交互按 `interactionId` 去重；`turn_end` 由服务端每回合只发一次；ACP 对话按状态迁移检测且首快照仅基线。
- **错误与停止同时存在**：`aborted` 优先归为「停止」，符合用户主动停止的直觉。
- **非活跃/未订阅对话**：不会响（未订阅收不到 WS 事件）；点击进入时也不会为已存在的待决交互补响。
- **多标签页**：每个打开的 App 页面各自播放（本地偏好由服务端加载；修改后其他已打开页面在下次刷新设置前仍用旧的内存值）。

## 6. 验证计划

- `tsc --noEmit`；`vitest run`（含新增 `apps/web/src/sound.test.ts` 与 `SettingsService notification sounds` 测试）；`npm run build`。
- 浏览器端到端：打开设置 → 声音，确认导航项、总开关、音量滑杆、5 个事件行、预设下拉与试听按钮正常渲染与无控制台错误；修改开关/预设/音量后刷新/重开设置确认已持久化到服务端 `settings.json`；测试对话结束/停止/错误/提问/审批触发对应声音（借助 AudioContext 探针或监听 `playSoundEvent` 调用）。
- 清理浏览器测试产生的对话/设置数据，确认未误改用户已有数据。

## 7. 实施记录（实现后补充）

- 已按上述方案落地：
  - `packages/protocol/src/index.ts`：声音常量/类型/默认值/`normalizeSoundSettings` / Zod 输入；`SettingsView.sounds`、`SettingsPatchInput.sounds`。
  - `apps/server/src/modules/settings/{service,service.test,routes}.ts`：读写、默认值、旧数据归一化、测试。
  - `apps/server/src/modules/prompts/assemble.test.ts`：测试里的 `StoredSettings` 补齐 `sounds` 默认值。
  - `apps/web/src/sound.ts` + `sound.test.ts`：Web Audio 合成预设、内存设置、启动加载/手势解锁、`playSoundEvent`、`soundEventForTurnEnd`。
  - `apps/web/src/App.tsx`：启动时安装手势解锁并加载声音设置。
  - `apps/web/src/features/chat/ChatView.tsx`：WS `turn_end` 与待决 `interaction` 触发提示音（待决交互按 id 去重）。
  - `apps/web/src/features/acp/AcpChatView.tsx`：ACP 独立对话轮询状态迁移触发对话结束/错误/停止/审批提示音（首快照仅基线）。
  - `apps/web/src/components/settings/SoundPanel.tsx`、`SettingsModal.tsx`、`components/Icon.tsx`、`styles/31-settings-extras.css`：设置导航「声音」、面板 UI、图标与样式、自动保存接线。
  - 文档：`README.md`、`docs/common-components.md`、`docs/project-outline.md`、`docs/design-philosophy.md` 同步更新。
- 与设计一致，无遗留待办。

## 8. 迭代记录：声音与通知（系统通知，2026-12-17）

- **背景**：用户要求增加系统通知，并参考原项目 `D:\pi-web-ui\web\src\notify.ts` 的实现，把「声音」设置扩展为「声音与通知」，在其中像提示音一样配置各阶段是否需要系统通知。
- **参考原项目结论**：
  - 使用浏览器 `Notification` API；权限只由用户操作触发请求，`permission !== "granted"` 不发送。
  - 系统通知仅当页面不在眼前时提醒：用 `document.hasFocus()`、`document.visibilityState`、窗口最小化矩形配合抑制判定 `shouldSuppressNotify`；Windows 最小化后焦点/可见性仍可能报 `true/visible`，因此通过 `screenX/screenY <= -10000` 或极小窗口尺寸识别最小化，并在 Windows 上超过 2 分钟无页面交互（`NOTIFY_IDLE_GRACE_MS = 120_000`）也照常提醒。
  - 不设置固定 `tag`（Windows 会用新通知静默替换同 tag 旧通知）；通知点击时关闭并 `window.focus()` 回到 App。
  - 提供「发送测试通知」：权限为 `default` 时先请求权限，绕过总开关/事件开关/页面在场抑制，并使用 `requireInteraction: true` 便于确认系统是否放行；不支持的浏览器/非安全上下文/权限被拒在界面给出原因。
  - 原项目把通知偏好存 `localStorage` 且支持 follow/on/off；App 按现有设置体系把偏好存服务端 `settings.json` 的 `notifications`，并简化为「总开关 + 5 个事件独立开关（布尔值）」，与提示音开关互不影响（默认总开关关闭、各事件开启）。
  - 原项目通过 Service Worker 优先展示通知（PWA 场景）；App 当前没有 PWA/Service Worker，直接用页面级 `new Notification()`，避免新增 SW 注册与离线缓存范围。
- **实现**：
  - 协议（`packages/protocol/src/index.ts`）：新增 `NotificationSettings { enabled, events: Record<SoundEventId, boolean> }`、`DEFAULT_NOTIFICATION_SETTINGS`、`normalizeNotificationSettings`、`NotificationSettingsInput`；`SettingsView.notifications`、`SettingsPatchInput.notifications`（可选，旧客户端/旧数据兼容）。
  - 服务端（`modules/settings/{service,routes,service.test}.ts`）：`StoredSettings.notifications` 默认值/读取归一化/更新持久化，GET/PATCH 返回 `notifications`；旧 `settings.json` 缺字段自动回退默认值；`assemble.test.ts` 的 `StoredSettings` 测试数据补齐。
  - 前端模块（`apps/web/src/notify.ts` + `notify.test.ts`）：`applyNotificationSettings` / `loadNotificationSettings` / `notifyEvent` / `sendTestNotification` / `requestNotificationPermission` / `notificationPermission` / `notificationsSupported` / `notificationBlockReason` / `currentPresence` / `shouldSuppressNotify` / `isCollapsedWindow` / `markActivity` / `isWindowsPlatform` / `NOTIFY_MESSAGES`；事件文案：对话结束 / 需要你回答 / 等待审批 / 对话出错 / 对话已停止。
  - 触发接线：`ChatView.tsx` 的 `turn_end` 与待决 `interaction`（按 id 去重）在 `playSoundEvent` 旁并列调用 `notifyEvent`；`AcpChatView.tsx` 轮询状态迁移（新待决审批 / 回合完成 / 错误 / 取消）同样同时触发两者；`App.tsx` 启动加载 `loadNotificationSettings()`。
  - 设置界面：`SoundPanel.tsx` 重命名扩展为 `SoundNotificationPanel.tsx`（并更新 `SettingsModal.tsx` 导入）；设置导航「声音」改为 **「声音与通知」**（图标 `bell`，`Icon.tsx` 增加 `Bell` 映射）。面板分四组：**提示音**（总开关/音量）、**提示音事件**、**系统通知**（启用系统通知总开关 + 浏览器通知权限状态徽标 + 发送测试通知按钮 + 权限/拒绝/不支持/测试结果提示条）、**通知事件**（5 类事件独立开关 + 恢复默认）。面板监听 `window.focus` / `visibilitychange` 同步权限变化；总开关开启时按需请求权限，拒绝则保持关闭并给出提示；搜索过滤支持「通知 / 系统通知 / 权限 / 测试」等关键词。
  - 样式：`styles/31-settings-extras.css` 的声音区块改为「声音与通知」，事件图标配色同时覆盖 `data-sound-event` 与 `data-notify-event`，新增 `.sound-test-btn` / `.sound-notify-banner` / `.sound-test-result.ok` 等；窄屏权限行与事件行自动换行。
  - 文档：`README.md`、`docs/common-components.md`、`docs/project-outline.md`、`docs/design-philosophy.md` 同步更新为「声音与通知」并补充 `notify.ts`、`settings.notifications`。
- **验证**：
  - `tsc --noEmit` 通过；`vitest run` 55 个测试文件、258 项全部通过（含 `notify.test.ts` 对最小化矩形、在场抑制、Windows 空闲宽限、权限/事件门控、测试通知与点击聚焦的测试，以及 `SettingsService system notifications` 默认值/持久化/旧数据兼容测试）；`vite build` 通过。
  - 隔离临时数据目录 + 独立端口浏览器端到端：设置导航显示「声音与通知」，四组控件正常渲染无控制台错误；用页面内 Mock `Notification` 验证「发送测试通知」会请求权限并发送 `App 系统通知`（`requireInteraction: true`）、提示成功且权限徽标变「已授权」；开启系统通知总开关/关闭单个事件后自动保存到 `/api/settings` 的 `notifications` 且不改 `sounds`；权限改为 `denied` 并触发 `focus` 后徽标/提示条即时更新；恢复默认回到 `enabled:false`、各事件 `true`；修改后刷新页面可正确恢复 UI 状态；搜索「通知」只显示系统通知两组。测试后已停掉隔离服务、删除临时目录并关闭标签页，未触碰现有服务与用户数据。
