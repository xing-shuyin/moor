# 对话分析（时间线 + 统计 + 指标时间线）

- 日期：2026-12-30
- 状态：已实现
- 涉及层：web（+ docs）

## 1. 背景与目标

底栏右侧已经显示当前对话的 4 个瞬时指标（上下文占用 / 首字延迟 / 输出速度 / 缓存命中率，见
`design/2026-12-17-statusbar-session-stats.md`），但用户看不到**一轮对话的时间都花在哪、工具用了多久、
花费/缓存/速度随时间怎么变**。目标：

1. **分段柱状时间线**：把对话按「轮」拆开，每轮画一条由多段拼成的横向柱，段与段之间有明确颜色与
   hover 详情，回答「这一步到底花了多长时间」。
2. **统计图表**：各类型工具的调用次数与耗时占比（饼/柱）、模型/工具/空档总耗时占比。
3. **指标时间线**：按模型步推进的折线图，展示累计花费额度、缓存命中率、输出速度、首次响应时间。
4. 附加（用户允许补充）：上下文占用推进曲线、总览卡片（轮数/步数/总花费/平均首字/平均速度）、
   每轮耗时/花费排行、失败工具与模型错误提示。

## 2. 不做什么（范围边界）

- 不改 engine / server / protocol：分析全部由前端从已持久化的消息派生（`AssistantMessage.timing`、
  `Thinking.durationMs`、`usage`、`tool_result.timestamp`），不新增接口、不新增持久化。
- 不做跨对话聚合统计（只分析当前打开的这一个对话）。
- 不引入新的图表库：复用已有的 `echarts`（懒加载），分段时间线用原生 DOM 实现（无需图表库、
  天然跟随主题 token、可键盘聚焦）。
- 不改 `features/chat/*`（与其他并行改动隔离）：分析组件、纯函数、样式各自独立成新的
  `features/analysis/` 与 `styles/53-analysis.css`。

## 3. 方案

### 数据采集（纯函数 `features/analysis/analyze.ts`）

输入是转录消息列表（`ChatMessage[]`，来自 `GET /api/conversations/:id/entries` 分页直到底），输出
`ConversationAnalysis`：

- **轮（turn）**：每条 `user` 消息开启一轮，到下一个 `user` 消息为止。轮内包含若干**段（segment）**：
  - `prep`：上一节点 → 本轮首个模型请求开始（排队、压缩、工具集装配等空档）。由
    `assistant.timestamp - assistant.timing.durationMs` 反推请求开始时刻得到，缺 `timing` 时跳过。
  - `ttft` / `output`：把一次模型步按 `timing.ttftMs` 与 `durationMs - ttftMs` 拆成「首字延迟」
    与「流式输出」两段（思考时长 `thinking.durationMs` 作为模型段的子信息展示，不额外占段，
    因为它本身包含在 `durationMs` 内）。
  - `tool`：一次工具调用一段，带工具名。耗时 = 该 `tool_result.timestamp` 与上一个时间戳之差。
    同一模型步里多个工具结果的完成时间戳几乎相同（`<= 50ms`）判定为**并行批次**：每个工具
    记真实墙钟耗时，但在堆叠柱里等分该跨度，保证柱长 = 真实经过时间（`barMs`）。
  - `gap`：工具结束后到下一次模型请求开始之间的空档。
- **指标（series，按模型步）**：`index`、时刻 `at`、`ttftMs`、`durationMs`、`outputTokens`、
  `tokensPerSec`（沿用 `session-stats.ts` 的「首字与结束几乎同时到达」退化保护：流式跨度不足
  100ms 或不足总时长 10% 时按整步时长算）、`cacheHitRate`（`cacheRead / (input+cacheRead+cacheWrite)`）、
  `contextTokens`、`costUSD` 与 `cumulativeCostUSD`。
- **工具统计**：按 `toolName` 聚合调用次数、墙钟总耗时、平均/最大耗时、失败次数与占比。
- **汇总**：轮/步/工具总数、总耗时（各段之和）、模型/工具/空档耗时、用量与花费合计、最近一次
  首字延迟与输出速度、整体缓存命中率、上下文占用峰值。

所有缺失数据的路径都要安全降级（老消息没有 `timing`：该步只计 token，不画模型段，统计口径
用「有 timing 的步」）。

### 展示（`ConversationAnalysisModal.tsx`）

弹窗 `size="xl"`，四个区块：

1. **总览卡片**：总时长 / 模型耗时 / 工具耗时 / 总花费 / token 合计 / 平均首字 / 平均速度 / 缓存命中。
2. **分段柱状时间线**：每轮一行（行首「轮 #n」+ 该轮总时长、花费），柱体用 flex 按 `barMs` 比例
   分段，颜色按段类型（模型-首字 / 模型-输出 / 工具按名字哈希配色 / 空档）。悬停 `data-tip` 显示
   段详情（工具名、耗时、token、ttft…），点击选中段在下方详情行显示完整信息。工具段带细条纹表示
   并行批次。
3. **统计图表**（ECharts）：工具耗时占比（饼，按墙钟耗时）+ 工具调用次数/平均耗时（柱，横向）；
   顶部耗时构成（模型/工具/空档）。
4. **指标时间线**（ECharts，标签切换）：花费额度（累计）、缓存命中率、输出速度、首次响应时间、
   上下文占用；点选 + `dataZoom` 缩放。

### 入口

底栏右侧统计组旁加一个「分析」图标按钮（`bottom.analysis`，bottombar 槽位），点击打开当前对话的分析
弹窗；数据在弹窗内按 `conversationId` 懒加载（`/api/conversations/:id/entries` 分页全量），
关闭即释放，后台零开销。

## 4. 影响与风险

- 只增文件 + 两个小接入点（`App.tsx` 传 `conversationId` 给 bottombar 槽位、`bottombar.tsx` 增加入口项）。
- 长对话（数千条消息）全量拉取一次，分段计算是 O(n) 纯函数；渲染按轮虚拟化暂不做，轮数过多时
  时间线区自身滚动。
- 工具耗时是时间戳差分估算（真实执行耗时在 WS 事件里，未落库），hover 文案标注「约」。

## 5. 取舍记录

- 不新增 `/api/conversations/:id/analysis`：分析口径是展示层派生（与 `session-stats.ts` 同层），
  落服务端会让「改了统计口径要动服务端」失去灵活性。
- 分段时间线不用 ECharts `custom` 系列：DOM 分段更容易做主题化、无障碍与点击选中，也避免为
  一个面板额外注册 chart 模块。

## 6. 追加（2026-12-30 晚）

- **入口搬家**：底栏「分析」按钮太挤，原 `bottom.analysis` 槽位撤掉，改放到顶栏「更多」`⋯` 菜单的 `topbar.more` 条目里。
  弹窗状态跟着从 `AnalysisEntry` 提到 `App.tsx` 的 `analysisTarget`：菜单行活在 `Dropdown` 里，菜单一关子节点就被卸载，
  弹窗挂在里面会“点了没反应”。子代理 / ACP 视图没有主对话，菜单行显示为不可用。
- **每步花费**：`usage.costTotal` 之前全链路没人填（协议里有字段，转发层只给 tokens），所以花费曲线恒为 0。
  现在由 `modules/chat/magpie-transport.ts` 按响应里实际跑的模型 id 查 `/v1/models` 的 `pricing`，用
  `step-cost.ts` 的 `computeStepCost` 算 `input × prompt + output × completion + cacheRead × cache_read + cacheWrite × cache_write`
  写进 `usage.costTotal`；未公布价格的模型不写（不拿 0 冒充免费）。历史消息没有模型 id，无法回溯，
  因此 `analyzeConversation` 增加 `pricedSteps`：一条都没有时花费页直接说明「这些消息没有记录花费」，而不是画一条 0 线。
- **指标时间线可多选**：五个指标单位互不相同（USD / % / tok/s / ms / tokens）。先试过「同图叠加、每项一条 y 轴
  左右交替外扩」，手机上直接翻车：两条左轴就有 56px×2 的堆叠间距外加各自的刻度文字，绘图区只剩不到一半，
  轴名还会挤在上方重叠。改成**整宽堆叠行**（小倍数图）：选中多项时每行一个 grid + 一条左轴，行标签压在轴上
  左上方，共用步号轴（只有最后一行出标签）并用 `axisPointer.link` 联动十字线，`dataZoom` 的 `xAxisIndex: "all"`
  一起缩放，高度按行数算（`metricChartHeight`）。实测 390px 视口下每行绘图区 ≈ 292–302px / 356px（约 83%）。
  只选一条时保持原样（单图 260px，左轴 + 淡填充）。x 轴步号改成 `interval: "auto"` + `hideOverlap: true` 抽稀。
  布局有回归测试：`metricLayout.test.tsx` 用 ECharts SSR（`renderer: "svg"`）跑真实 option 并量 SVG 里的
  绘图区宽度、行标签 y 坐标与步号间距。
