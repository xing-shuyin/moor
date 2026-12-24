# 底部状态栏会话统计（上下文 / 响应速度 / 回复速度 / 缓存命中率）

- 日期：2026-12-17
- 状态：已实现
- 涉及层：engine / protocol / web / docs

## 1. 背景与目标

底部状态栏目前只在左侧显示连接状态、生成中状态与对话模式文字，右侧为空。用户希望看到当前对话的运行质量指标：

1. **上下文**：当前上下文占用 / 模型上下文窗口（token 与百分比）。
2. **响应速度**：模型请求到首个流式 token 的延迟（TTFT，首字延迟）。
3. **回复速度**：模型流式生成阶段的输出速度（output tokens/s）。
4. **缓存命中率**：会话累计的提示缓存命中比例（`cacheRead / (input + cacheRead + cacheWrite)`）。

指标需同时覆盖实时流式回合与历史对话（刷新/切换对话后不丢），并且旧转录与导入对话缺少计时数据时能优雅降级。

## 2. 不做什么（范围边界）

- 不新增设置项、不改变引擎八端口 / 微内核服务表。
- 不修改 `data/` 下已有文件格式（仅作为可选字段随 assistant 消息写入原有 JSONL 转录）。
- 不引入第三方图表/状态库；不把统计扩展到 ACP 查看器与子代理视图（查看子代理/ACP 时右侧统计显示 `--`）。
- 不在请求链路上额外发探测请求；所有指标来自已有模型响应与既有用量字段。

## 3. 方案

### 数据与协议

- `packages/engine/src/transport/types.ts` 新增 `MessageTiming { ttftMs, durationMs }`，`CoreAssistantMessage` 增加可选 `timing?: MessageTiming`。
- `packages/protocol/src/index.ts` 新增同名 `MessageTiming`，`AssistantMessage` 增加可选 `timing?: MessageTiming`。
- `message.timing` 是模型步骤的运行时元数据，随消息天然写入转录；旧消息/导入消息没有该字段（兼容）。

### 引擎

- `packages/engine/src/runtime/turn-loop.ts` 在每个 `streamOnce()` 请求开始时记录时间：
  - 首个非空 `text_delta` / `thinking_delta` / `tool_call_delta` 到达时间 − 请求开始时间 = `ttftMs`；
  - 流结束时间 − 请求开始时间 = `durationMs`；
  - 成功步骤的 timing 附加到 `assistant_message`（失败/重试步骤不落账，最终成功尝试单独计时）。
- 引擎不计算派生比率；只记录原始计时，口径留给前端纯函数。

### 前端

- `apps/web/src/features/chat/session-stats.ts`：纯函数 `deriveSessionStats(messages, contextWindow)`：
  - 上下文：最后一条带 `usage` 的 assistant 消息的 `input + cacheRead + cacheWrite + output`（与 `SessionMeter` 一致），窗口来自当前模型目录的 `contextWindow`；
  - 缓存命中率：累计 `cacheRead / (input + cacheRead + cacheWrite)`；
  - 响应/回复速度：取最新一条带 `timing` 的 assistant 消息；回复速度 = `output / ((durationMs - ttftMs) / 1000)`，无流式阶段时回退到总时长；
  - 提供 `formatCompactTokens()` 用于 `12.4k / 128k` 紧凑显示。
- `ChatView.tsx`：
  - 从 `detail.entries` + 当前模型窗口实时派生统计，并通过 `onStatsChange` 上报 `App.tsx`；
  - 流式期间用 `turn_start` → 首个 delta 的本地计时即时展示本步响应速度，`assistant_message` / `turn_end` / 重试 / 切换对话时清理或切换到持久化 `timing`。
- `apps/web/src/components/StatusStats.tsx` + `App.tsx` 的 `bottombar` 右侧插槽（`bottom.stats`，`align="end"`）：显示 `上下文 12.4k/200k (6%)`、`响应速度 850ms`、`回复速度 42.3 tok/s`、`缓存命中率 87%`；悬停 `[data-tip]` 显示精确数值与计算口径；无数据时显示 `--`。
- 样式写入 `apps/web/src/styles/05-statusbar.css`（`.status-stats` / `.status-stat` / `.stat-ico` / `.stat-v`），沿用主题 token 与等宽数字。**最终形态见第 8 节：已移除文字标签 `.stat-k`，改为纯图标 + 数据。**

### 持久化与降级

- timing 与 usage 随 assistant 消息存在于转录 JSONL；刷新/重启后仍可重算全部四项指标。
- 旧消息/导入对话没有 `timing`：上下文与缓存命中率仍可按 usage 计算，响应/回复速度显示 `--`；完全无 usage 时四项均为 `--`。
- 切换对话清空当前统计；查看子代理/ACP 时右侧显示占位 `--`，返回主对话自动恢复。

## 4. 备选方案与取舍

- **只在浏览器内存计时**：实现最省，但切换对话/刷新即丢失，也无法区分历史步骤；未采用。
- **服务端另建内存统计并通过 WS 广播**：需要新增事件与状态同步、仍然不持久；未采用。
- **在 `TokenUsage` 里混入计时字段**：会污染供应商用量口径；改为消息上独立可选 `timing` 字段。

## 5. 风险与边界情况

- 重试：失败尝试不落账；前端 `model_retry` 时重置本地计时并计入退避延迟。
- 中止/错误：失败消息不提交；中止消息若提交则保留已有 timing，不影响其他统计。
- 自动压缩：上下文在当前步 usage 到达后刷新为最新值；压缩瞬间沿用上一次占用。
- 上下文窗口未知（模型列表未加载/自定义模型缺失）：只显示 token 数，不显示百分比。
- 样式：状态栏固定 20px 高，内容不换行；窄窗口由 `.statusbar` 的 overflow 裁剪，不破坏布局。

## 6. 验证计划

- `npm run typecheck`
- `npm run test`（含新增 `session-stats.test.ts` 与 `turn-loop.test.ts` timing 用例）
- `npm run build`
- 核对浏览器状态栏四项显示、流式期间响应速度更新、刷新后数值保留、无 timing 旧对话显示 `--`。

## 7. 实施记录

- 已实现 engine/protocol 可选 `timing`、`turn-loop` 计时采集、`session-stats.ts` 派生与格式化、`StatusStats` 状态栏条目、`ChatView` 实时/持久化 stats 上报与 `App` 插槽接线。
- 新增测试：`apps/web/src/features/chat/session-stats.test.ts`（派生口径、降级、紧凑格式化）、`packages/engine/src/runtime/turn-loop.test.ts`（timing 采集）。
- 文档同步：`README.md`、`docs/design-philosophy.md`、`docs/project-outline.md`、`docs/common-components.md`。

## 8. 迭代记录：精简为纯图标 + 数据（不使用文字标签）

- 日期：2026-12-17
- 用户要求：这几个指标都不要用文字，尽量用图标加数据，并且一定要精简。
- 改动：
  - `StatusStats.tsx` 移除所有 `.stat-k` 文字标签；每项改为 `<Icon 11px> + 精简数值`，四项包在 `.status-stats`（`role="group"`）中，间距 7px：
    - 上下文占用：`gauge` 仪表图标 + `23%`（窗口未知时显示紧凑 token 如 `12.4k`，无数据 `--`）；精确 `tokens / window（percent）` 放到悬停 tooltip。
    - 首字延迟：`timer` 秒表图标 + `850ms` / `1.25s`（无数据 `--`）；tooltip "首字延迟：…"。
    - 输出速度：`zap` 闪电图标 + `42.3/s`（≥100 取整；无数据 `--`）；tooltip 保留 `tok/s` 完整说明与精确值。
    - 缓存命中率：`database` 数据库图标 + `87%`（无数据 `--`）；tooltip 给出缓存读取 / 提示 tokens。
  - `Icon.tsx` 新增 Lucide 映射 `gauge: Gauge`、`timer: Timer`、`zap: Zap`、`database: Database`。
  - `05-statusbar.css` 删除 `.stat-k`，新增 `.status-stats` 与 `.stat-ico` 颜色/悬停样式；文字说明只存在于 `data-tip` 与 `aria-label`（无障碍可读，不占界面）。
- 验证：`npm run typecheck`、`npm test`（47 文件 / 193 用例）、`npm run build` 通过；浏览器（8787，打开有 usage 的普通对话）实测底栏只显示 4 个图标 + `0%`、`--`、`--`、`74%`，四项宽度 22–35px，tooltip 仍含完整中文口径与精确 token 数，无 console 错误；ACP 视图空统计同样只显示图标 + `--`。
- 文档同步：根 `README.md`、`docs/design-philosophy.md`、`docs/project-outline.md`、`docs/common-components.md`、本设计文档。
