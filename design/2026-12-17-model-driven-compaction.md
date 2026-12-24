# 模型自主压缩上下文（compact_context 工具 + 阈值提醒 + 硬阈值兜底）

- 日期：2026-12-17
- 状态：已实现
- 涉及层：engine / protocol / server / web / docs

## 1. 背景与目标

当前 App 的上下文压缩是**纯阈值自动压缩**（`prompt-profiles-context-strategy` 落地）：

- 引擎 `DefaultCompactor.shouldCompact` 在每轮开始前按 `contextWindow × compactThreshold` 判断，超过就整段摘要早期历史；
- 模型返回上下文溢出错误时压缩并重试一次；
- 另有 `microcompact`（替换旧的非错误工具结果）与 `toolResultMaxChars`（首尾截断超大工具输出）在请求侧做机械减量。

这套机制可预测、能兜底，但有两个明显短板：

1. **系统不知道什么重要**。它只能按“保留最近 N 条”切，正在用的约束、关键路径、某次失败尝试的根因是否在压缩区里纯靠运气；压缩发生在任意轮次边界，可能正好打断调试。
2. **长回合内没有机会压缩**。`AgentSession.startTurn` 只在回合开始检查阈值；一个持续几十步工具调用的回合里，除非溢出，否则不会压缩。

另一方面，模型自己也不知道还剩多少上下文预算，单靠提示词里写“换任务时压缩一下”不可靠；让它负责内容判断、系统负责计量和兜底，才是合理分工。

**目标**：

1. 新增内置工具 `compact_context`：模型可在回合内任意时刻调用，**自己决定压缩什么**（保留多少近期消息、必须保住的要点、交接说明、摘要侧重点）。
2. **语义触发 + 预算触发并行**：工具描述（`promptGuideline`）给出“新任务 / 阶段收尾”等事件条件；系统在 `compactNudgeThreshold` 处向模型注入一条**不落转录**的预算提醒，把“何时压、压什么”交给模型决定。
3. **硬阈值兜底不丢**：达到 `compactThreshold` 模型仍没行动，由系统在执行边界自动压缩；溢出压缩维持现状。提示词配置里可关闭模型自主压缩（退回当前行为）。
4. 压缩结果采用**结构化摘要**（State / Pinned / Digest），跨多次压缩**确定性携带**上一轮的 State / Pinned，避免“对摘要再摘要”导致细节衰减。
5. 压缩事实仍以转录的 `compaction` 节点为准：**不改转录 schema、不改 SQLite schema、不丢原文**，重放/分叉/重启行为不变。

## 2. 不做什么（范围边界）

- 不改 `TranscriptCompactionEntry` / `transcript_entries` 表：仍是 `summary + keepFromId`，不新增字段、不做数据迁移。
- 不做多段任意选择（例如“删第 3–7 条、保留第 9 条、再删第 12 条”）：v1 仍只做**一次前缀压缩 + 尾部保留**；内容取舍通过 `preserve / focus / handoff / keep_recent` 表达。
- 不做压缩后原文的检索/展开工具；原文本来就在转录里，后续要加“回看已压缩历史”不需要迁移数据。
- 不引入单独的摘要模型或子代理：摘要请求沿用 `compactor` 服务（同模型、同 `sessionId` 路由头）。
- 不改 `microcompact`、`toolResultMaxChars`、上下文文件/记忆注入策略；它们是请求侧变换，与压缩节点互补。
- 不覆盖 ACP 对话/独立 ACP 任务：外部 Agent 自己管理上下文。只作用于主对话与子代理（原生 `AgentSession`）。
- 不做摘要的人工编辑、回滚按钮或“恢复被压缩段”的 UI；前端只做只读展示。

## 3. 方案

### 3.1 总体流程

```
每步请求前 ── 预算评估（实际用量 / 模型估算）
   │              ├─ ≥ nudgeTokens 且工具可用且未刚提醒过 → 请求里追加【临时】预算提醒（不进 messages/转录）
   │              └─ 否则不追加
   ▼
模型请求 ── 模型可选调用 compact_context(handoff/preserve/focus/keep_recent)
   ▼
工具批次执行（compact_context 只登记请求，不立即改消息）
   ▼
执行边界 onStepBoundary（turn-loop 新增回调）
   ├─ 有待执行的模型压缩请求 → 以模型指令执行压缩（trigger=model）
   ├─ 否则 ≥ 硬阈值（compactThreshold）且开启自动压缩 → 自动压缩（trigger=auto）
   └─ 否则不动
   ▼
排空 steer 队列（压缩期间新到的插话在此原样入尾，不丢）
   ▼
下一步请求 / 回合结束

回合开始前：仅当 ≥ 硬阈值才自动压缩（trigger=auto）；介于提醒线与硬阈值之间时交给模型
上下文溢出：现有路径压缩并重试一次（trigger=overflow）
```

核心原则：**触发交给系统计量，内容交给模型判断，硬阈值兜底。**

### 3.2 协议与设置（`packages/protocol/src/index.ts`）

`PromptContextStrategy` 增加两个字段（其余保持不变）：

| 字段 | 含义 | 默认 |
| --- | --- | --- |
| `modelCompaction: boolean` | 是否启用模型自主压缩（注册 `compact_context` 工具 + 注入预算提醒）。总开关仍是 `autoCompact`；`autoCompact=false` 时整体关闭 | `true` |
| `compactNudgeThreshold: number` | 预算提醒阈值（占上下文窗口比例，0.1–0.9），必须小于 `compactThreshold` | `0.6` |

- 既有 `compactThreshold` 语义明确为**强制压缩阈值**（硬阈值，默认 0.8），不再承担“提醒”角色；`keepRecentMessages`、`compactInstructions` 沿用。
- `PromptContextStrategyInput` Zod 校验与 `normalizeContextStrategy`（`apps/server/src/modules/prompts/profiles.ts`）：补齐缺省字段（旧配置自动获得 `modelCompaction: true, compactNudgeThreshold: 0.6`），并把 `compactNudgeThreshold` 收敛到 `[0.1, compactThreshold - 0.05]`。
- 事件：`CoreEventMap["session:compacted"]` 扩展为
  ```ts
  { sessionId, keptCount, trigger: "model" | "auto" | "overflow" | "manual", tokensBefore?: number, tokensAfter?: number }
  ```
- `ChatEventPayload` 增加 `{ type: "context_compacted"; trigger; keptCount; tokensBefore?; tokensAfter? }`，供对话流实时插入分隔线。
- 内置配置（`profiles.ts`）六个 profile 均显式写入 `modelCompaction: true, compactNudgeThreshold: 0.6`，硬阈值保持各自现值（0.8–0.85）。

### 3.3 新工具 `compact_context`

新文件 `packages/engine/src/plugins/compact-tool.ts`，形态对齐 `todo_write`（`createCompactContextToolPlugin({ request })`，由宿主注入执行回调）：

- `name: "compact_context"`，`namespace: "core"`，`capabilities: []`（不碰文件/命令/网络/子进程，因此只读模式可用，**不经过审批门禁**），`defaultExposure: "model-only"`（内联声明、只能由模型顶层调用：codemode 脚本拿不到真实的锚点 callId，且它渲染为工具卡）。
- 描述与 `promptGuideline` 的唯一来源是 `packages/engine/src/contracts/tool-descriptions.ts` 的 `BUILTIN_TOOL_DESCRIPTIONS.compact_context` + 插件里的 guideline（自动进入 `## Tool Guidelines`；工具不活跃时提示词里也不会出现）。
- 参数 schema（全部可选，均可校验后收敛）：

  | 参数 | 类型 | 说明 |
  | --- | --- | --- |
  | `reason` | string | 为什么现在压（写入事件/日志，便于观测） |
  | `keep_recent` | integer | 保留最近多少条消息原文；缺省用 `keepRecentMessages`，范围 `[0, 50]` |
  | `preserve` | string[] | 必须原样活下来的事实：路径、ID、约束、命令、结论；最多 20 条、每条 ≤ 500 字符 |
  | `handoff` | string | 写给压缩后的自己的交接：当前目标、已确认决策、未完成事项、下一步；≤ 4000 字符 |
  | `focus` | string | 摘要应侧重的方面（如“只保留与登录 bug 有关的线索”） |

- **事件条件（guideline 文案，适配 App 工具名）**：
  - 用户开始一个**新的顶层任务**、且旧任务不再需要细节时；
  - 一个阶段收尾、即将进入大量读文件/跑命令的新阶段前（如调研完 → 开始实现）；
  - 发现较早的探索、大段工具输出已经没用了时；
  - 给 `handoff` 写当前目标与下一步，给 `preserve` 写必须存活的精确路径/ID/约束；
  - 不要在紧密耦合的调试步骤中间压缩；最近细节还要用就先别压。
- **执行语义是“登记”而不是“当场改消息”**：`execute` 调宿主回调 `request(args, execCtx)`，宿主转给 `session.requestCompaction(...)`。成功后立刻返回文本结果：“Compaction scheduled … will be applied before your next step”（`details: { scheduled: true, keepRecent, preserveCount, hasHandoff }`）。真正的压缩在工具批次结束后由 `onStepBoundary` 执行，因此**工具结果仍在尾部**，下一步请求看到的是 `摘要 + 保留尾 + 本次 tool_call/tool_result`。
- 拒绝条件直接以 `isError: true` 文本返回给模型：`modelCompaction` 未开启、`autoCompact` 关闭、本步已经登记过一次（同一步多个调用先到先得，其余提示“already requested”）、`keep_recent` 已经覆盖全部历史（“Nothing earlier to compact, use a smaller keep_recent”）、距离上次压缩太近且没有新内容（冷却：至少新增 6 条消息，防止来回空压）。
- 工具目录：`apps/server/src/modules/tools/catalog.ts` 的 `BUILTIN_ORDER`、`buildBuiltinTools` 的桩插件、`catalog.test.ts` 同步加入；前端 `MessageItem.tsx` 的 `TOOL_LABELS`（`compact_context: "压缩上下文"`）与 `toolVisual` 映射复用现有图标。
- 注册点：`chat/runtime.ts` 与 `subagents/service.ts` 仅在 `autoCompact && modelCompaction` 时注册（`request` 回调指向各自的 `session`，沿用 `toolSearch` 的 `onPromote` 写法）；设置 → 工具里被禁用后，会话按活跃工具集判定为“不可用”，也不再注入提醒。子代理同样可用（没有用户可问，更依赖它自己整理上下文）。

### 3.4 引擎：在安全边界执行压缩

**turn-loop（`packages/engine/src/runtime/turn-loop.ts`）**

- `TurnLoopOptions` 增加两个可选回调：
  - `onStepBoundary?: () => Promise<void> | void`：在**本步全部 tool_result 落账之后、排空 steer 之前**调用（位置在现有“push toolResults”与“drainSteer”之间）。
  - `getEphemeralMessages?: () => readonly CoreMessage[] | undefined`：每步请求前调用；返回的消息追加在 `context:messages` waterfall 之后、模型请求消息的最后，**只用于本次请求**，不写入 `opts.messages`、不落转录。与 `microcompact` 等请求侧变换同一性质。
- 只读批次可并行：`compact_context` 是 `capabilities: []` 的只读工具，与其他只读工具同批并行执行也安全——它只写 session 上的 `pendingCompaction`（先到先得），不在 `execute` 内触碰消息数组。

**AgentSession（`packages/engine/src/runtime/session.ts`）**

- 新增 `requestCompaction(input: CompactionDirective, meta: { callId: string }): { ok: true } | { ok: false; reason: string }`：只允许在 `running` 阶段登记；写入 `pendingCompaction = { ...input, callId }`；本步已有待执行请求时拒绝。
- 新增 `handleStepBoundary()`（由 `onStepBoundary` 调用）：
  1. 有 `pendingCompaction` → 取走它，执行 `runCompaction({ trigger: "model", directives, anchorCallId: callId })`；不论成败清空 pending。
  2. 否则若 `autoCompact && usedTokens ≥ softCapTokens（硬阈值）` → `runCompaction({ trigger: "auto" })`。
  3. 否则不动。
- 把现在散在三处的压缩逻辑（`compactNow`、回合开始前检查、溢出重试）收敛成一个私有 `runCompaction(input)`：
  1. 快照当前 messages；计算尾部切分点 `keepStart = min(findSafeKeepStart(msgs, keepRecent), anchorIndex)`；`anchorIndex` 是含 `compact_context` 调用的那条 assistant 消息的下标（`anchorCallId` 定位），**强制保留它与其后所有 tool_result**，保证请求里不会出现“没有对应 tool_call 的 tool_result”或反之。`findSafeKeepStart` 继续保证不拆开 `assistant(tool_call)` 与 `tool_result`。
  2. `keepStart <= 0` 时跳过（记日志/事件，不替换消息）。
  3. 调 `compactor.compact({ ..., customInstructions, directives, signal, sessionId })`；摘要格式化由压缩器完成（见 3.6）。
  4. 成功：先 `recordCompaction(summary, keptCount)` 落转录节点（保持“先落盘再换内存”的现有顺序），再原地替换 `this.messages` 为 `[摘要 user 消息, ...kept]`，`meter.recordCompaction(...)`，`ctx.emit("session:compacted", { trigger, keptCount, tokensBefore, tokensAfter })`，重置提醒状态与冷却计数。
  5. 失败（摘要模型报错/中止）：**消息原样不动**；`model` 触发时记下一次性 `compactionFailureNotice`，下一步请求的临时消息里告知模型“Compaction failed: …; history is unchanged, continue or retry”，然后清除；`auto` 触发在边界失败时按非致命处理（不炸回合，后续还有硬阈值/溢出兜底）；`overflow` 与 `manual` 维持现有抛错语义。
- 阶段与并发：模型触发的压缩发生在 `running` 阶段内的步与步之间，**不进入 `compacting` 相位**（`compacting` 仍只用于 `compact()` 门禁与回合开始/溢出路径）；压缩期间新到的用户消息走现有投递门进 `steerQueue`，`onStepBoundary` 返回后才排空并原样追加到压缩结果尾部，不会落进快照被吞掉。回合中止/退订时清空 `pendingCompaction`，转录不变。
- 回合开始前检查（`startTurn`）保留，但只按硬阈值 `softCapTokens` 触发；处于 `[nudge, hard)` 区间时**不**自动压缩，让模型在回合里看到提醒后自行决定。
- 现有 `softCapTokens` 字段名保留（语义即 `compactThreshold × contextWindow`），避免波及宿主与测试；新增 `SessionContextSettings.nudgeTokens?: number` 与 `modelCompaction?: boolean`。
- 预算口径：`usedTokens = max(meter 最近一次真实 usage 推出的 contextTokens, estimateTokens(messages))`，窗口取 `transport.getModelInfo(model).contextWindow`；窗口未知（≤0/undefined）时既不提醒也不硬压缩（与现状一致，只靠溢出兜底）。`estimateTokens` 不计图片，真实 usage 计入，取 max 即偏保守。

**提醒注入与节流**

- 触发条件：`autoCompact && modelCompaction && 工具在活跃集中` 且 `usedTokens ≥ nudgeTokens`。
- 节流：`lastNudgeTokens` 记录上次提醒时的用量；只有从未提醒过、或用量比上次提醒又涨了 `0.05 × contextWindow` 才再次注入；压缩成功后清零。效果是 60% → 65% → 70% → 75% 逐级提醒，80% 硬阈值兜底。
- 文案（英文，与现有提示词一致）示例：
  > `[Context budget] Context usage is about 64% (82k / 128k tokens). If earlier history is no longer needed — especially before starting a new task or a new phase — call compact_context to summarize it now. Put current goal/decisions/next steps in handoff and facts that must survive in preserve.`
- 形态：一条临时 `user` 消息，带固定前缀 `[Context budget]`，放在请求消息最后（最显眼的位置——长上下文里埋在系统提示词顶部的条件最容易被忽略）。不写转录，不影响 `projectMessages` 重放。若个别 provider 不接受连续 user 消息，实现时在 `MagpieTransport` 出口把该临时消息合并到上一条 user 内容末尾（同为请求侧变换）。

### 3.5 压缩器与摘要格式（`packages/engine/src/runtime/compactor.ts`）

- `CompactionInput` 增加可选
  ```ts
  directives?: {
    reason?: string;
    focus?: string;
    preserve?: readonly string[];
    handoff?: string;
  };
  ```
- `DefaultCompactor.compact()` 的摘要 prompt 在现有固定要求（关键决策、文件路径、约束、错误、未解决项）与 profile 的 `compactInstructions` 之外，追加模型指令：`focus` 原文；`preserve` 列表要求“这些要点必须出现在摘要中且不得改写含义”；`handoff` 提示“摘要无需重复交接说明”。
- 摘要由**代码确定性拼装 + 模型只写 Digest**，格式固定：
  ```markdown
  ## State
  <handoff 原文；没有则写保留自上一份摘要的 State；都没有则省略本节>
  ## Pinned
  - <preserve 原文条目>
  - <从上一份摘要携带的 Pinned 条目>
  ## Digest
  <模型生成的早期历史摘要：关键决策、文件路径、约束、错误、未解决项>
  ```
  - `State` / `Pinned` 即使摘要模型出错漏写也由代码保证存在；单节上限 4000 字符，超出时保留新条目、丢弃较旧携带项并标注 `…(older pinned items truncated)`。
  - 仍以 `[Conversation Summary]\n` 前缀进入上下文（`COMPACTION_SUMMARY_PREFIX` 不变），转录 `summary` 存不带前缀的正文，`projectMessages` 无需改动。
- **滚动携带**：压缩前从待摘要消息里找到最近一条 `[Conversation Summary]` 消息，按标题提取其 `## State` 与 `## Pinned`；本次没有模型提供 `handoff` / `preserve` 时原样顶替，有提供时以新的为准并保留未冲突的旧 Pinned。这样 `auto` / `overflow` 压缩也能承接模型上次写的交接，不会因为模型没来得及再调用一次就把交接洗掉；旧格式（没有这些标题）的摘要仍按普通文本交给 Digest 总结。
- `createCompactorPlugin`、`Compactor` 接口、`shouldCompact` 均不变；`compactNow()` 保留为手动入口（trigger `manual`）。

### 3.6 宿主接线（`apps/server`）

- `chat/runtime.ts`：
  - 插件表按 `strategy.autoCompact && strategy.modelCompaction` 条件加入 `createCompactContextToolPlugin({ request: (input, execCtx) => session ? session.requestCompaction(input, { callId: execCtx.callId }) : ... })`；
  - `getContextSettings` 返回 `nudgeTokens = contextWindow × compactNudgeThreshold`、`modelCompaction` 与现有 `softCapTokens`、`autoCompactionInstructions`；
  - 会话创建后用 `session.ctx.on("session:compacted", p => this.publish(conversationId, { type: "context_compacted", ... }))` 把事件发给前端（`turn-loop` 的 `TurnEvent` 不需要新增成员）。
- `subagents/service.ts`：同样两处改动（子代理用现有的 `sessionRef` 间接引用会话，与 `toolSearch` 的 `onPromote` 写法一致）。
- `prompts/assemble.ts` 不改：事件条件随工具 `promptGuideline` 进入 `## Tool Guidelines`，工具不活跃时提示词同步消失；`GET /api/settings/prompt` 预览自然一致。
- `settings` 相关：`PromptsPanel` 的上下文策略子标签新增「模型自主压缩」组：开关、提醒阈值 %、强制压缩阈值 %（原“压缩触发阈值”改名并加说明：模型没行动时兜底）、保留最近消息数；`SettingsModal.tsx` 的自动保存 payload 收敛新字段并保证 `nudge < hard`（编辑提醒阈值越过硬阈值时自动让路）。
- 不改 `apps/server/src/infra/db/*`：`compaction` 节点读写路径原样。

### 3.7 前端（`apps/web`）

- 对话流：`context_compacted` 实时事件与历史里的 `compaction` 条目都渲染为一条低对比度分隔线（新小组件 `features/chat/CompactionDivider.tsx`，无通用组件可复用，必须新增）：`上下文已压缩 · 模型自主 / 自动兜底 · 保留 N 条 · 约 78k → 21k tokens`，可展开只读查看摘要（State / Pinned / Digest）。普通模式完整显示；极简/安静折叠收为内联胶丸；安静模式保持现有间隙规则。工具卡 `compact_context` 走普通工具卡（参数与“scheduled”结果）。
- 设置页按 3.6 增加控件；状态栏上下文占用仪表无需改动（压缩后 `session:usage_updated` 与 `session:compacted` 都会刷新）。
- 样式只在现有 `styles/*.css` 模块里用主题 token，不新增全局入口。

### 3.8 对设计原则的影响

- 不新增端口、不新增服务键、不新增依赖；`compact_context` 是普通内置工具（`tools.register`），压缩仍是 `compactor` 服务的能力，状态仍归 `AgentSession`。
- 转录仍是唯一事实源：压缩只在 `onStepBoundary` 读写消息并追加 `compaction` 节点；`projectMessages` 单源投影不变，实时与重放一致。
- 请求侧临时消息（提醒/失败通知）延续 `applyContextPolicy` 的“只变换发给模型的请求、不动转录”原则，挂在 `TurnLoopOptions` 显式回调上，不污染消息数组。
- 模型可见的触发条件只写一份（工具 guideline / description），不在多个 system prompt 里复制。

## 4. 备选方案与取舍

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 维持纯阈值自动压缩 | 保留为兜底，不作为全部 | 便宜、确定，但不懂任务语义，长回合内不触发；模型无法在自然断点主动整理 |
| 只在提示词里写事件条件（如“换新任务时自己压”） | 作为 guideline 保留，不单独使用 | 模型不知道剩余预算；条件在长上下文里最不显眼；无法保证执行，也没有兜底 |
| 阈值提醒 + 模型工具，不要硬兜底 | 否 | 模型可能忽略、模型不支持工具调用或供应商行为异常时会直接溢出 |
| 工具 `execute` 内立即压缩 | 否 | 会拆散 `assistant(tool_call)` 与后到的 `tool_result`；turn-loop 的局部索引与 `steerQueue` 竞态；改为“登记 + 边界执行”后都自然解决 |
| 让模型自己写整份摘要（省一次摘要调用） | 否（v1） | 一次工具调用要写完整历史摘要质量不稳、格式漂移、还占输出预算；模型只写 `handoff/preserve`，Digest 仍由压缩器看全文生成 |
| 多段任意删除 / 按消息 id 指定 | 否（v1） | 需要改 `compaction` 节点形状（多段 keep/删）、`projectMessages`、SQLite 读写与分叉；收益可用 `keep_recent + preserve + focus` 覆盖大半。后续可评估 `keepFromId` 列表化 |
| 把 State/Pinned 存成新的转录条目或插件旁述 | 否 | `custom` 条目被投影忽略，要生效得改投影与数据库；直接放进 `summary` 正文零迁移，且 UI/重放天然可见 |
| 摘要交给更便宜的小模型 | 后续可选 | 需要模型选择与失败回退策略，超出本次范围；`compactor` 可替换，后续在插件层换实现即可 |
| 单独加“回看已压缩历史”工具 | 后续可选 | 原文都在转录里，数据不丢；先把压缩决策做好 |

## 5. 风险与边界情况

- **模型不调用 / 忙于任务忘记**：硬阈值在步边界兜底；提醒按 5% 窗口递增重复；提醒文案直接点名“如果正准备开始新任务或新阶段”。
- **模型滥用（频繁空压、压缩后立刻再压）**：工具在 `keep_recent` 覆盖全部历史时直接拒绝；同一步重复调用只接受第一个；冷却要求上次压缩后至少新增 6 条消息；压缩不减少 token 时跳过替换。每次压缩都打 `trigger/reason/tokensBefore/After` 便于发现抖动。
- **压缩失败**：不替换消息、不落节点；模型触发时下一步告知失败原因；硬阈值/溢出继续按现有路径处理；摘要请求沿用 `signal`（用户停止会中止摘要）。
- **并发与竞态**：只读批次并行调用安全（只登记）；压缩期间新到的用户消息留在投递门队列，边界后追加为尾部保留；回合在边界前中止则丢弃待执行请求；排队中的 follow-up 在回合收尾后作为新回合处理。
- **转录一致性**：`recordCompaction` 用尾部消息条数定位 `keepFromId`，强制保留 `anchor` 后 `keptCount` 包含锚点及其工具结果，定位仍正确（工具结果已在本步 `onMessageCommitted` 落盘）。先落节点再换内存的现有顺序保留。
- **token 估算偏差**：`estimateTokens` 是字符/4 且不计图片；预算取“真实 usage”与“估算”较大值，偏向早提醒而非晚溢出；窗口未知的模型只靠溢出压缩。
- **提醒消息兼容性**：个别网关不接受连续 user 消息时在 `MagpieTransport` 出口合并进上一条 user 文本；仍不落转录。
- **设置热更新**：每步重新读取 `getContextSettings`；模型压缩运行中被关闭时，边界丢弃 `pendingCompaction` 并在下一步告知模型；工具被用户在设置里禁用同样视为不可用、不提醒。
- **只读/权限**：`capabilities: []` 属只读工具，只读模式可用且不经审批；它不接触工作区与网络，无新增攻击面。压缩摘要内容来自历史消息，摘要与 `preserve/handoff` 仅作为文本存储，不被执行。
- **多模态**：压缩区里的图片只留在转录 `blobs` 与原始消息中，不再进入活跃上下文（与现有行为一致），需要在 UI 提示中说明。
- **旧数据兼容**：无 schema 迁移；旧 profile 缺字段由 `normalizeContextStrategy` 补默认；旧压缩摘要无 State/Pinned 标题，按普通文本参与下一次 Digest。
- **成本**：一次模型压缩 = 一次工具调用步 + 一次摘要请求（与现有自动压缩相同量级的摘要开销）；提醒只在跨阈值时注入几十 token。

## 6. 验证计划

- **单元测试（vitest）**
  - `turn-loop`：`onStepBoundary` 在 tool_result 落账之后、steer 排空之前调用；`getEphemeralMessages` 只进请求不进 `opts.messages`；边界钩子抛错不破坏既有结果。
  - `AgentSession`：`requestCompaction` 仅在 running 可登记、同一步先到先得；边界执行后 `messages` 为“摘要 + 尾部”，锚点 assistant(tool_call) 与其 tool_result 相邻且下一步请求消息结构合法；硬阈值兜底只在无待执行请求且 ≥ 阈值时触发；回合开始前仅硬阈值自动压缩；提醒按 5% 步进与压缩后重置；压缩期间到达的 steer 原样保留；失败保留原消息并生成一次性失败通知；中止清空 pending；工具不在活跃集/策略关闭时不提醒。
  - 压缩器：`directives` 进入摘要请求；`State/Pinned` 由代码拼装且不被模型输出覆盖；超长截断规则；第二次压缩确定性携带上次 State/Pinned；旧无标题摘要回退为普通文本。
  - 协议/设置：`normalizeContextStrategy` 默认值与 `nudge < hard` 收敛；`catalog.test.ts` 包含 `compact_context`；工具 schema 校验与拒绝文本。
- **构建**：`npm run typecheck`、`npm test`、`npm run build`。
- **浏览器端到端 + 真实模型**：构造长工具链任务，观察到 60% 提醒 → 模型在任务切换处调用 `compact_context` 并带 `handoff/preserve` → 下一步请求已压缩且工具调用配对合法 → 转录新增 compaction 节点、原文仍在 → 刷新/重放得到相同活跃消息、前端显示分隔线 → 第二次压缩 State/Pinned 保留 → 关闭「模型自主压缩」后无提醒、无工具且行为退回现状 → 用不会调用工具的模型验证 80% 硬阈值兜底与溢出重试。清理验证产生的测试对话与数据目录。

## 7. 实施记录（实现后补充）

已按方案实现。实际落地：

- **engine**
  - `runtime/compactor.ts`：`CompactionDirectives` / `CompactionTrigger`、`CompactionInput.{keepRecent,directives}`、导出的 `findSafeKeepStart`；`DefaultCompactor` 生成结构化摘要（`## State / ## Pinned / ## Digest`）——State/Pinned 由代码确定性拼装，Digest 由摘要模型生成；从上一份 `[Conversation Summary]` 的 Digest 之前解析并携带 State/Pinned（新 `preserve` 在前、旧 Pinned 去重接后，单节 4000 字符上限 + 截断标记）。
  - `runtime/turn-loop.ts`：`onStepBoundary`（tool_result 全部落账后、排空 steer 前）与 `getEphemeralMessages(step)`（只追加在请求末尾、不写 messages/转录）。
  - `runtime/session.ts`：`SessionContextSettings.{nudgeTokens,modelCompactionEnabled,keepRecent}`、`requestCompaction`（running 才登记、重复请求/距上次压缩不足 6 条新消息/无更早历史时拒绝）、`handleStepBoundary`（待执行模型请求优先，否则硬阈值自动兜底）、统一 `performCompaction`（先写 compaction 节点再原地替换消息；失败保留原消息并生成一次性失败通知）；`session:compacted` 携带 trigger / tokensBefore / tokensAfter；`compactNow` 走同一实现。实际用量在会话内用“本回合最近一次模型步 usage”与 `estimateTokens(messages)` 取较大值，避免新会话从保留尾消息的旧 usage 恢复后误判（未直接用 `SessionMeter` 的恢复值做阈值判断）。
  - `plugins/compact-tool.ts`：`compact_context` 工具与 `COMPACT_CONTEXT_GUIDELINE`；`contracts/tool-descriptions.ts` 增加描述，`kernel/types.ts` 扩展 `session:compacted`。
- **protocol / server**
  - `PromptContextStrategy` 增加 `modelCompaction` / `compactNudgeThreshold`（Zod 输入中可选以兼容旧客户端，归一化补默认并保证 `nudge ≤ hard - 0.05`，下限 0.1）；`ChatEventPayload` 增加 `context_compacted`；新增 `CompactionMark` 与 `ConversationDetail/ConversationEntriesPage.compactions`。
  - `prompts/profiles.ts` 默认值（`modelCompaction: true`、`compactNudgeThreshold: 0.6`）与收敛；`tools/catalog.ts` 加入 `compact_context` 桩；`chat/runtime.ts` 与 `subagents/service.ts` 按 `autoCompact && modelCompaction` 注册工具、传 `nudgeTokens/keepRecent/modelCompactionEnabled`；主对话在 `session.ctx` 上监听 `session:compacted` 并发布 `context_compacted`。
  - `infra/db/transcript-repository.ts` 的 `getEntryPage` / `getConversationDetailPage` 返回当前页 seq 范围内的 `compactions`（不改表结构、不做迁移）；`conversations/routes.ts` 的 `/entries` 响应带上 `compactions`。
- **web**
  - `SettingsModal.tsx` / `PromptsPanel.tsx`：模型自主压缩开关、提醒阈值、强制压缩阈值改名与联动收敛、摘要/文案更新。
  - `MessageItem.tsx` 增加 `compact_context` 标签与图标（`archive`）；新增 `features/chat/CompactionDivider.tsx` 与 `styles/06-chat-messages.css` 中 `.compaction-divider*` 样式；`ChatView.tsx` 处理 `context_compacted`（静默刷新加载分隔线），普通模式通过 `entry-pages.ts` 的 `mergeCompactionMarks` / `interleaveCompactionMarks` 按 seq 插入可展开的只读摘要分隔线。
- **文档**：`README.md`、`docs/project-outline.md` 已同步。

与设计的偏差：

1. **工具暴露级别用 `model-only` 而不是 `direct`**：`compact_context` 依赖顶层工具调用的 `callId` 作为保留锚点，codemode 脚本内的调用没有对应的 assistant `tool_call`，且该工具渲染为可展开卡片；`model-only` 仍内联声明给模型，但阻止脚本内调用。
2. **历史分隔线只在普通模式显示**：极简/胶囊与安静折叠模式不插入历史压缩分隔线（保持原有紧凑折叠/滚动手感）；实时 `context_compacted` 不维护临时前端条目，只触发静默刷新（此时 compaction 节点已落盘），下一次 `turn_start` 刷新也会带上。
3. **compaction 元数据以独立 `compactions` 列表下发**：不把非消息条目混入 `MessageEntry`，避免波及所有以 `entry.message` 为前提的渲染/折叠逻辑；服务端 `EntryPage` 增加必填 `compactions`，协议字段可选。
4. **trigger 与 token 前后值不落库**：不改转录 schema，因此刷新后的历史分隔线仅显示“上下文已压缩”并可展开摘要；trigger/tokens 只存在于实时 WS `context_compacted` 事件中。
5. **提醒与冷却使用固定常量**：重复提醒步长 5% 窗口、冷却 6 条新消息、失败通知一次性，均未做成设置项。

验证结果：`npm run typecheck` 通过；`npm test` 65 个测试文件 / 316 个测试全部通过（新增 `runtime/compactor.test.ts`、`runtime/session.test.ts`，补充 `turn-loop.test.ts`、`prompts/profiles.test.ts`、`tools/catalog.test.ts`、`infra/db/migrate-legacy.test.ts`、`features/chat/entry-pages.test.ts`）；`npm run build` 成功。

真实模型端到端演练（2026-12-17，重启服务后）：临时复制当前配置为演练配置（`compactNudgeThreshold: 0.1`、`compactThreshold: 0.2`、`keepRecentMessages: 2`），用 `auto/big-pickle`（160k 窗口）在 app 工作区新建对话：第 1 步 `read` `transcript-repository.ts`、第 2 步 `read` `runtime.ts`，第 3 步模型收到预算提醒后调用 `compact_context`（带 `reason/handoff/preserve/keep_recent: 2`），工具返回成功；边界执行后 WS 收到 `context_compacted { trigger: "model", keptCount: 2, tokensBefore: 25211, tokensAfter: 551 }`；第 4 步模型看到结构化摘要并回复 `COMPACTED_OK` + handoff 中的下一步 + 两个 preserve 路径。分页条目返回 8 条消息条目 + 1 个 `compactions` 节点，摘要含 `## State` / `## Pinned` / `## Digest` 且原文仍在转录；新开一轮（新会话从转录恢复）模型正确回答了当前任务/下一步和两个 preserve 路径。演练后已恢复原配置（`builtin:claude-code`，6 套内置配置）并删除演练对话，服务健康检查正常。前端分隔线仅通过 API 数据与构建验证，未在真实浏览器中截图确认。

后续待办：回看已压缩历史工具、多段压缩（`keepFromId` 列表化）、可替换摘要模型、把提醒/冷却常量暴露为策略选项。
