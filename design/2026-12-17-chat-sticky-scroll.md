# 对话粘底跟随与「回到底部」按钮

- 日期：2026-12-17
- 状态：已实现
- 涉及层：web / docs

## 1. 背景与目标

主对话与子代理对话在流式输出时没有稳定自动跟随，且用户向上翻阅历史后没有任何回到最新位置的入口。

目标（可验证）：

- 停在底部 24px 内时，任何内容高度增长（流式正文/思考、工具卡片展开、图片与富媒体块异步渲染、窗口或侧栏尺寸变化）都自动保持在底部；
- 用户主动向上滚动（滚轮 / 滚动条 / 触摸 / 键盘）后立即停止自动回底，不抢滚动；
- 离开底部后，在输入区停靠栈顶部出现悬浮「回到底部」按钮（默认隐藏，指针靠近或键盘聚焦才显示），点击立即回底并恢复跟随；按钮始终紧贴最上层停靠项（任务清单 / 提问 / 审批 / 收件箱）或输入框，不预留布局空隙；
- 切回底部附近（≤24px）自动恢复跟随并隐藏按钮；
- 切换对话、发送、重问、子代理追问继续强制回底；
- 主对话、子代理对话、实时思考块共用同一套逻辑，无第三方依赖。

## 2. 不做什么（范围边界）

- 不引入第三方滚动库（如 `use-stick-to-bottom`），保持纯 React + 原生 CSS；
- 不做平滑滚动动画（`scroll-behavior: smooth` 会与流式高频增长、用户滚轮竞争，直接设置 `scrollTop` 最稳定）；
- 不改消息布局、不新增聊天协议/服务端字段、不持久化滚动位置；
- ACP 只读查看器保持独立，不接入聊天滚动 hook。

## 3. 方案

- **纯逻辑留在 `features/chat/useStickyScroll.ts`**（主对话 / 子代理 / 实时思考共用）：
  - `ref` 绑定滚动容器，`contentRef` 绑定会随内容增长的内容包裹层（`.chat-inner`），用回调 ref 以兼容条件挂载；
  - `ResizeObserver` 同时观察滚动容器（输入框长高、窗口/侧栏缩放导致视口变化）与内容层（任何原因导致的内容高度变化），在用户处于跟随态时把 `scrollTop` 设为 `scrollHeight`；
  - `onScroll` 只按「距底 ≤ 24px」更新 `following` 状态，状态不变时不触发 React 重渲染；
  - 额外监听 `wheel`（向上滚且 scrollTop > 0）与 `touchmove`（向下拖内容且 scrollTop > 0），在滚动事件异步到达前就标记离开跟随，避免与 ResizeObserver 抢帧；
  - `jumpToBottom()` 恢复跟随并立即回底；导出 `STICKY_BOTTOM_THRESHOLD` / `distanceFromBottom()` 纯函数便于测试；
  - 滚动容器加 `overflow-anchor: none`，避免浏览器滚动锚定在 DOM 变化时自行调整 `scrollTop` 干扰跟随。
- **入口 UI**：
  - `ChatView.tsx` 与 `SubagentConversation.tsx` 把 `contentRef` 挂到 `.chat-inner`，移除原来按 `entries.length/live.text/...` 手动调用 `followBottom()` 的 effect（依赖列表永远覆盖不全，这是此前跟随不稳定的根源）；
  - `!following` 时在 `.inputbar-inner`（含通用 `.inputbar-dock` 停靠栈 + 输入框）顶部上方渲染共享 `ScrollJumpButton`（`.chat-jump-reveal` + `.chat-jump-btn`），`position:absolute` 锚定在 `.inputbar-inner` 顶部上方；停靠栈为空时自然贴输入框，有任务/问卷/审批/通知或未来停靠项时贴最上层停靠项；默认 `opacity:0; pointer-events:none`，仅指针进入按钮附近热区或 `:focus-within` 时显示，不占布局空间；
  - 按钮使用主题 token、`backdrop-filter`、`data-tip` 与 `:focus-visible` 强调色轮廓，窄屏同样居中。
- **实时思考块**：`LiveThinkingText` 改用同一个 `useStickyScroll`，保留 `.live-tail-jump` 样式与嵌套滚动区域行为，删除重复的本地跟随代码。
- **对设计原则的影响**：符合「纯 React + 原生 CSS、模块不重复造轮子、样式写在所属区块模块、文档同步」；不触碰 engine/protocol/server。

## 4. 备选方案与取舍

- **继续补 `useEffect` 依赖数组**：无法覆盖图片加载、mermaid/echarts 异步渲染、窗口缩放、卡片展开等高度变化，放弃。
- **`MutationObserver`**：能监听 DOM 变化但拿不到真实布局高度（图片加载、字体变化不触发），还需额外结合 ResizeObserver，复杂且不必要。
- **把按钮放进 `.chat-scroll` 做 `position: sticky`**：按钮自身会进入滚动内容，出现/消失改变 `scrollHeight`，容易触发跟随抖动，放弃。
- **平滑滚动**：视觉更好但难以处理高频流式增长与用户中断，稳定性优先，放弃。

## 5. 风险与边界情况

- 初始加载 / 切换对话：`jumpToBottom()` 重置 `following=true`，条件挂载的 `.chat-inner` 通过回调 ref 触发 observer 重新绑定并补一次贴底；
- 内容不足一屏：不存在离底状态，不显示按钮；向上滚轮但 `scrollTop === 0` 不会误关闭跟随，避免下一条消息不跟随；
- 用户停在中间时新内容到达：`following=false`，ResizeObserver 不滚动，按钮保持可见；
- 滚动条拖动 / PageUp / Home：由 `onScroll` 距底判断兜底；
- 子代理对话轮询刷新同长度消息内容：resize 观察内容高度变化，不再依赖 `entries.length`。

## 6. 验证计划

- `tsc --noEmit`、`npm test`（新增 `useStickyScroll.test.ts` 纯函数测试）、`npm run build`；
- 浏览器端手动验证：长对话向上滚动出现按钮、点击回底、滚回底部附近按钮消失、流式/工具卡片展开时保持贴底、子代理对话与切换对话行为一致。

## 7. 实施记录（实现后补充）

- 已完成：重写 `useStickyScroll.ts`（ResizeObserver + wheel/touch 意图 + `following`/`contentRef` 导出），`ChatView.tsx` / `SubagentConversation.tsx` 接入 `contentRef` 与 `.chat-jump-btn` 按钮，`ThinkingMarkdown.tsx` 的 `LiveThinkingText` 复用同一 hook；新增 `useStickyScroll.test.ts`；样式落在 `styles/06-chat-messages.css`（按钮与 `overflow-anchor`）和 `styles/07-composer.css`（`.inputbar` 定位上下文），`styles/25-tool-details.css` 补 `.live-thinking-text { overflow-anchor: none }`。
- 与设计偏差：无；额外删除了各视图里已冗余的手动 `followBottom()` effect，改为 hook 内部统一监听。
- 验证：`tsc --noEmit`、`npm test`（44 文件 / 181 测试）、`npm run build` 通过；真实浏览器验证了长对话上滚出按钮、点击回底并隐藏、跟随态内容增长自动贴底、离开底部后内容增长不被拉回。
- 文档已同步：`docs/common-components.md`、`docs/design-philosophy.md`、`docs/project-outline.md`、`README.md`。无遗留待办。

## 8. 后续打磨（2026-12-17）

- **自动跟随竞态修复**：`useStickyScroll` 新增 `resolveScroll` 纯函数并记录上次 `scrollTop` / 自身钉底位置：跟随态下内容增长导致 `scrollHeight` 变大而 `scrollTop` 尚未跟上时继续贴底重钉，不再把异步 scroll 事件误判为用户离开底部；任何向上滚动（滚轮/触摸/滚动条/按键，哪怕仍在 24px 内）都立即退出跟随，只有向下滚回 24px 内才恢复跟随。
- **悬浮按钮贴边与悬停显隐**：抽出共享 `features/chat/ScrollJumpButton.tsx`（`variant="composer" | "thinking"`），默认隐藏，窗口 `pointermove` 判断指针是否在按钮热区（±16px）或键盘聚焦时显示；`ChatView` / `SubagentConversation` 把按钮放进 `.inputbar-inner`，锚点自动落在 `.inputbar-dock` 顶部（无停靠项时贴输入框）；实时思考块也复用同一组件。
- **停靠栈与间距收紧**：`ChatView` 用 `.inputbar-dock` 包裹 `TodoStrip`、收件箱、`ApprovalCard` / `QuestionCard`（未来停靠项直接加入即可），`gap: 8px` / `margin-bottom: 8px`，空栈零高度；消息流底部 padding 收紧到 4px、`.inputbar` 顶部 padding 收紧到 4px、`.chat-inner` 最后一项去 margin-bottom，使最后一条消息与停靠栈/输入框之间仅约 8px。
- 验证：`tsc --noEmit`、`vitest`（新增 `resolveScroll` 用例）、`npm run build`；真实浏览器验证有任务清单对话中最后消息到任务清单约 8px、任务清单到输入框 8px、上滚后按钮隐藏、指针移到按钮附近才显示且贴任务清单上方 4px、无任务对话时贴输入框上方 4px、点击回底恢复跟随、流式期间持续 `dist=0`。

## 9. 流式正文零延迟贴底（2026-12-30）

现象：AI 最终正文流式输出时画面仍有「跳跃」。真机测量（临时 E2E，逐帧采样 `.msg-live` 与 `.chat-scroll`）定位到两个原因：

- **实时正文被渲染了两份**：`ChatView` 的 live 区在工具卡片前后各挂了一个 `LiveAnswerTail`，同一条流式文本渲染成两个 markdown 正文，内容高度翻倍、每帧两倍重排，回合结束 `live → persisted` 切换时高度再塌一半，视觉上就是整段正文在跳。删除工具卡片之后的那份（保留与落库顺序一致的「思考 → 正文 → 工具」位置）。
- **贴底走缓动导致滞后**：增量文本逐帧增长时，指数缓动（τ=48ms）让最新一行先落到视口下方，再用 3–5 帧滑进来，逐行累积成可见抖动（测量：贴底期间距底最大 95px、单帧 `scrollTop` 跳动 40px）。

改法：

- `useStickyScroll.ts` 的 `follow()` 改为**同帧贴底**：增长量 ≤ 一个视口高度（`instantPinLimit(clientHeight)`，下限 `PIN_INSTANTLY_MIN_PX`）时直接在 `ResizeObserver` 回调里写 `scrollTop`（该回调在布局后、绘制前执行，因此不存在「已绘制但最新文字在折线外」的帧）；只有单帧跨度超过一屏（整段区块/富文本块一次性落地）才保留缓动滑行，且滑到窗口内即收尾。
- 自身写入识别由「待消费事件计数器」改为**记下写入值并按值比对**（`ownScrollTopRef`）：浏览器的 scroll 事件会跨帧合并，计数器会漂移并把真实用户滚动当成自家写入；同时自身写入触发的 scroll 事件不再改写 `following`（靠这种写入落到 `distance 0` 不等于用户滚到底部）。
- `resolveScroll` 规则顺序调整为「向上移动优先」：内容在上方收缩导致浏览器钳制 `scrollTop` 也算向上移动，此时不恢复跟随（否则阅读历史时会被拽回实时输出）。`useStickyScroll.test.ts` 同步更新并新增 `instantPinLimit` 用例。

验证：真机逐帧采样（92 个绘制前采样点）`maxPaintDistance = 0`（贴底零滞后）、live 正文节点数 = 1；`npm run test:scroll` 四个场景全过、`scripts/chat-ui-e2e.ts` 10 项全过；`useStickyScroll` 纯函数用例 + `npm test` 通过。

## 10. 跟随时的大块增长改为缓动滑行（2026-12-30）

反馈：对话流上移是「瞬间移动」，希望改成有动画的流畅滚动。根因是 §9 把同帧贴底窗口设成 `max(240, clientHeight)`——一个视口内的高度增长全部单帧写 `scrollTop`，于是整段正文/代码块/工具卡片/回合结束 `live → persisted` 换形落地时，内容整体瞬移几百像素。

改法（三档，按单帧增长量选）：

| 单帧增长 | 行为 | 理由 |
| --- | --- | --- |
| `≤ PIN_INSTANTLY_PX`（48px，约两行） | 同帧贴底 | 逐行流式时视口位移恰好等于增长量，屏幕上的旧文本完全不动、只有新文本出现；这也是 §9 要保住的零滞后 |
| `48px < 增长 ≤ glideLimit(clientHeight)`（`max(640, 视口高)`） | 缓动滑行 | 一整块内容落地（消息/段落/代码块/工具卡/图片解码/回合换形）时，滑上去比瞬移自然 |
| `> glideLimit` | 直接贴底 | 这时不是「一块落地」而是整页内容一次性出现（首屏、切换对话、分页），滑行会变成内容在屏幕上爬半秒 |

- `glideStep(remaining, dtMs)` 纯函数：时间基准（用 rAF 真实帧间隔，60/120/144Hz 手感一致）、指数 ease-out（τ = `GLIDE_TAU_MS` 80ms，约 3τ≈240ms 收尾）、速度上限 `GLIDE_MAX_SPEED_PX_PER_MS` 4.5（≈75px/60Hz 帧，避免大跳跃第一帧吃掉 20% 距离的「抽动」）、帧间隔上限 `GLIDE_MAX_FRAME_MS`（切标签页回来不会一帧跳完）；距离进入 `PIN_INSTANTLY_PX` 内即收尾贴死，不留蠕动尾巴。
- 滑行期间新内容到达**不打断**滑行：rAF 循环每帧重取目标 `scrollHeight - clientHeight` 继续逼近。稳态滞后 = 到达速率 × τ，真实流式速率下不足一行；刻意不为「消除滞后」而打断动画（那等于退回瞬移）。
- `prefers-reduced-motion: reduce` 时一律同帧贴底（`prefersReducedMotion()` 用共享的 `MediaQueryList` 缓存，热路径不重复查询）。
- 用户上滚（`wheel` / `touchmove`）仍立刻 `cancelSmoothScroll()` 并退出跟随；`jumpToBottom()`（切换对话/发送/重问/回到底部按钮）保持瞬时。

验证（真机逐帧采样，一次性脚本 `.tmp/scripts/smooth-scroll-check.ts`，已删除）：

- 600px 整块落地：13 个移动帧、最大单帧 75px、无回退、249ms 收敛到 `dist = 0`（改前为单帧 600px 瞬移）；
- 逐行流式（每 60ms 长高 26px）：最大滞后 30px（≈1 行），最终 `dist = 0`；
- `prefers-reduced-motion: reduce`（CDP `Emulation.setEmulatedMedia`）：单帧贴底；
- 回归：`npm run test:scroll` 四个场景全过、`useStickyScroll.test.ts` 15 项通过、`npm run build` 通过。临时脚本与 `.tmp/e2e/` 现场包已清理；数据目录为 `runE2E` 的 `os.tmpdir()/app-e2e-*`，随机端口，未触碰默认 `data/`。
