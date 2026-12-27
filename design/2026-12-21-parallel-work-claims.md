# 并行修改提醒、文件占用与等待（claim_files）

- 日期：2026-12-21（原设计） / 2026-12-24（精简版，已实现）
- 状态：**已实现**（v1 占用 + 事件 + 节流提醒；v2 精简版：写入自动占用、回合级等待、精准释放通知）
- 涉及层：server（为主）/ engine（仅 `promptGuideline` 文案与工具描述）/ web（已落地，不动）

## 1. 相对原 v2 的 5 项精简

| 项 | 原 v2 | 精简后 |
| --- | --- | --- |
| 写入碰撞（E3） | 自动占用 + 登记 waiting + 警告 | **仅在 `free` 时自动占用**；碰撞时只登记等待 + 警告 + 通知对端，不写入 `claims` |
| `claim` vs `write` | `claim` 整体替换、`write` 追加 | **统一为追加/合并（upsert）**，移除一律走 `release` |
| 等待结构 | 独立 `FileWait`（TTL / title / workspaceId / 到期通知） | 轻量 `Map<conversationId, {workspaceId, paths:Set}>`，随回合 `finally` 清空；无独立 TTL、无过期通知 |
| TTL 过期（E8） | 产出 `ReleaseOutcome` 发通知 | **静默清理**（占用过期连同已被它阻塞的等待一起丢掉） |
| `packages/engine` | 可选新增 `details.paths` | **不改 engine 协议**，宿主中间件直接读 `args.path` |

## 2. 目标与非目标

目标：

1. **占用（claim）**：显式 `claim_files` 或写入 `free` 路径时自动获得占用，带可选意图；同工作区其他运行中对话可见。
2. **等待与精准释放提醒（waiting）**：`claim` 或写入**当前被他人占用的路径**时登记到本回合等待集合；对方释放（主动释放 / 回合结束 / 对话删除）后，等待方在**下一步**收到「已释放、现在可以改」的精准通知，等待项随之移除。
3. **节点事件驱动**：开始、声明、写入碰撞、主动释放、回合结束、对话删除 —— 即时投递一次性 `[Parallel work]` 事件行。
4. **节流状态块**：有并行工作时首步一次完整状态块，之后每 **10 步**最多一次；单对话零注入。
5. **AI 主动释放**：`claim_files({ action: "release", paths? })` 立刻释放并触发通知。
6. **零硬锁**：不拦截 `write` / `edit`。

非目标：不跨工作区；不解析 `bash` 里的改动；不新增数据库 / 迁移 / 协议事件 / 前端面板；不向空闲对话投递事件。（后续已改：子代理在并行项上与普通对话等价——共用 `ParallelWorkCoordinator`、同样 `claim_files` / 写入观测 / 提醒，只读子代理只观察不占用。）

## 3. 数据结构与状态机

全部为运行时内存态（`apps/server/src/modules/claims/service.ts`，不落库、重启即清）。

| 概念 | 存储结构 | 生命周期 |
| --- | --- | --- |
| 占用 Claim | `Map<conversationId, FileClaim>`（`paths/title/note/updatedAt/expiresAt`，30 分钟 TTL 兜底） | 显式 `release` / 回合结束 / 对话删除 / TTL 静默过期 |
| 等待 Waiting | `Map<conversationId, {workspaceId, paths: Set<string>}>` | 释放通知送达 / 自己 `release` 该路径 / 回合结束 / 对话删除 |
| 通知队列 Notice | `Map<conversationId, string[]>`（runtime 持有） | 下一步投递即清空；回合结束 / 删除清空 |

等待是否仍被阻塞始终由当前 `claims` 实时推导（`waitingOn` = 同工作区其他占用的重叠），不存「被谁占用」快照。

```
free ──(我 claim / 我 write)──▶ held（追加进我的 claims）
free/held ──(别人 claim)──▶ contended
   └─ 我若对该路径 claim / write → 记入我的 waits（不写 claims），收到提示
contended ──(对方 release / 回合结束 / 删除)──▶ free
   └─ 等待该路径且已无其他重叠占用 → 从 waits 移除 + 发「已释放」通知
held ──(我 release / 回合结束 / 删除)──▶ free
   └─ 广播对端 + 解除等待该路径的对端 waits
```

## 4. 事件矩阵（`[Parallel work]` 事件行，一次性投递到下一步）

| # | 触发节点 | 状态变化 | 通知谁（同工作区、运行中） | 文案要点 |
| --- | --- | --- | --- | --- |
| E1 | 开始一轮 | 加入 `busyMeta` | 其他运行中对话 | `"A" (cA) just started a turn in this workspace.` |
| E2 | 声明占用 `claim` | 无冲突路径追加进 `claims`；冲突路径记入 `waits`（不写 `claims`）；`note` 覆盖或保留 | 调用方（同步结果）；其他运行中对话 | 调用方：冲突 + 已进入 waiting；对端：`"A" (cA) now claims P`（标注是否与对方重叠） |
| E3 | 写入命中他人占用 | **不写 `claims`**；记入 `waits`；不拦截写入 | 写入方（结果末尾 `⚠` 行）；占用方（下一步事件，同一对端同路径只发一次） | 写入方：`⚠ P is claimed by "B" (cB) — you are waiting on it and will be notified when released.`；占用方：`"A" (cA) just wrote P, which you claim.` |
| E4 | 主动 `release` | 删除对应 `claims` 与自己的 `waits`，计算 `resolved` | 其他运行中对话 + `resolved` 等待方 | 对端：`"A" (cA) released its claims P.`；等待方见 E7 |
| E5 | 回合结束（`finally`） | 清空全部 `claims` / `waits` / 通知队列，移出 `busyMeta` | 其他运行中对话 + `resolved` 等待方 | `"A" (cA) finished its turn and released its claims P — those paths are free to edit now.` |
| E6 | 对话被删除 | 同 E5 | 其他运行中对话 + `resolved` 等待方 | `"A" (cA) was removed; its claims P are released.` |
| E7 | 等待解除（随 E4 / E5 / E6） | 从等待方 `waits` 移除该路径 | 该等待方 | `\`P\` is free now — "A" (cA) released it. You can claim and edit it now.`（结束 / 删除时对应 `finished its turn and released it` / `was removed and released it`） |

写入 `free` 路径：静默追加进本对话 `claims`，不广播。TTL 过期：静默清理，不发事件。

## 5. 提醒节流与投递

走既有 `getEphemeralMessages` 通道（只影响本次模型请求，不进转录 / 历史 / 导出）：

1. 无并行工作（无 peers、无 waiting）且无待投递事件 → 重置 `lastReminderStep = 0`，返回 `null`（**0 token**）。
2. 有并行工作且（`lastReminderStep === 0` 或 `step - lastReminderStep >= PARALLEL_REMINDER_INTERVAL_STEPS`=10）→ 输出**状态块**（`Your claims` / `⏳ Waiting on` / 其他对话及占用与重叠），此刻有事件则附在块后；`lastReminderStep = step`。
3. 否则若队列有事件 → 只输出**事件行**（不改 `lastReminderStep`）。
4. 否则 `null`。

事件行与状态块同一步时合并为一条消息；队列投递即清空；回合结束 / 删除丢弃未投递事件。

## 6. 工具面与准则

`claim_files({ action?: "claim" | "release" | "list", paths?: string[], note?: string })`：

- `claim`（默认）：**追加/合并**无冲突路径到占用；与对端重叠的路径记入等待并提示冲突；`note` 覆盖或保留原 note。
- `release`：移除指定路径（省略 `paths` = 全部）的占用与自己的等待，触发 E4 / E7。
- `list`：只读视图：我的占用、我的等待（`⏳ Waiting on: path (held by …)`）、其他运行中对话与占用、重叠标注。

结果文本：`Claims now: …` / `Released …` / `Your claims: …` + 冲突段 + 等待段 + 并行对话段。

`promptGuideline`（engine `plugins/file-claims.ts`）已补一句：声明是累积的（`claim_files` 只加不减，收尾用 `release`）；写入或编辑他人占用的文件会自动进入 waiting，等释放通知或用 `send_to_conversation` 协调后再改。

## 7. 写入观测（`observe-tool.ts`）

宿主插件 `createFileProductionPlugin({ onProduced })`，用引擎现成的 `tools.use` 中间件链（`registry.execute` 会走中间件，含 `codemode` 嵌套调用）：

1. `next()` 执行原工具。
2. `result.isError` 或工具名不是 `write` / `edit` → 原样返回。
3. 取 `args.path`（非空字符串），交给宿主 `onProduced`（runtime `runTouchProduced` → `claims.touch`）：
   - 路径 `free`：静默追加进 `claims`（保留已有 note / 标题），返回 `null`。
   - 路径被他人占用：不写 `claims`，记入 `waits`；新登记的等待给占用方入队 E3；返回 `⚠` 警告行。
4. 有警告行则追加到工具结果（不改 `isError`）。

`bash` 不观测。（后续已改：非只读子代理同样传 `fileProduction`。）

## 8. 文件与接线

| 文件 | 内容 |
| --- | --- |
| `apps/server/src/modules/claims/service.ts` | `FileClaimService`：`declare`（upsert + 冲突转等待）、`touch`、`dropPaths`、`release` 返回 `ReleaseOutcome { released, resolved }`、`waitingFor`、`get/listIn/peersOf/clear`、`prune`（静默清过期占用与被其阻塞的等待） |
| `apps/server/src/modules/claims/paths.ts` | 路径规范化（Windows 分隔符、根内相对化、根外绝对 posix、`.`）、`claimsOverlap` / `globBase` / `globToRegExp` |
| `apps/server/src/modules/claims/reminder.ts` | `renderParallelWork`（状态块 + 等待段 + 事件行）、`nextParallelWorkReminder`（节流 + 事件合并）、`waitingEntries`、`renderClaimResult`、事件渲染（started / claim / released / finished / removed / write warning / peer touched / wait resolved） |
| `apps/server/src/modules/claims/observe-tool.ts` | `createFileProductionPlugin`：`write` / `edit` 成功调用观测 + 警告行追加 |
| `apps/server/src/modules/claims/index.ts` | 模块导出 |
| `apps/server/src/modules/chat/runtime.ts` | `busyMeta` / `workNotices`、`collectParallelPeers`、`notifyWorkspacePeers`、`notifyResolvedWaits`、`parallelWorkContext`、`runClaimFiles`、`runTouchProduced`；`execute` 开始 / `finally`、`release()`、`shutdown()`；`ChatRuntimeDeps.claims` |
| `apps/server/src/modules/chat/turn-toolset.ts` | `claimFiles` / `touchProduced` 宿主传给 `hostTools` |
| `apps/server/src/modules/tools/session-toolset.ts` | `SessionHostToolOptions.claimFiles` / `fileProduction` → 挂 `createFileClaimPlugin` / `createFileProductionPlugin`；（后续已改：`claim_files` 不再列入子代理不可用） |
| `apps/server/src/modules/tools/catalog.ts` | 工具目录条目与桩（`claimFiles: { claim }`） |
| `packages/engine/src/plugins/file-claims.ts` | `claim_files`（参数校验、`promptGuideline`、`defaultExposure: "direct"`、`capabilities: []`） |
| `packages/engine/src/contracts/tool-descriptions.ts` | `claim_files` 描述 |
| `apps/server/src/main.ts` | 构造 `FileClaimService` 注入 `ChatRuntime` |
| `apps/web/src/features/chat/tool-meta.ts` / `components/Icon.tsx` | `claim_files` 卡片标签 + `lock` 图标 |

与原始精简方案的一处实现偏差：等待表每对话额外存了 `workspaceId`（`Map<conversationId, {workspaceId, paths}>`），保证跨工作区互不干扰；其余按方案。

## 9. 测试

- `claims/paths.test.ts`：规范化、目录 / glob 重叠、Windows 路径、根外绝对路径。
- `claims/service.test.ts`：upsert 追加 + note 覆盖 / 保留；冲突路径不入 `claims` 而入等待；`touch` 空路径静默占用、被占路径等待且不重复；释放部分路径只在无阻塞时解除等待；自己 `release` 解除自身等待；TTL 静默清理含被阻塞等待；工作区隔离。
- `claims/reminder.test.ts`：状态块 / 等待段 / 事件行 / 节流（首步、每 10 步、事件即时、并行结束重置）/ 各类文案。
- `claims/observe-tool.test.ts`：成功 `write` / `edit` 回调 + 警告行追加；非写工具、缺失路径、失败调用不触发。
- `plugins/file-claims.test.ts`：参数校验、能力与准则。
- `tools/catalog.test.ts`、`chat/turn-toolset.test.ts`：工具目录与工具集漂移守卫。
- 验证：`npm run typecheck`、`npx vitest run`、`npm run build`。

## 10. 场景走查（人工）

1. A `claim_files(["src/api/**"])` → B 起手第 1 步状态块见 A。
2. B `write src/api/x.ts` → 写成功，B 结果末尾 `⚠` 警告；B `claim_files list` 显示 `⏳ Waiting on: src/api/x.ts`（且不在 B 的 `claims`）；A 下一步收到 E3 `"B" just wrote src/api/x.ts, which you claim.`。
3. B 再 `write src/b.ts`（free）→ 静默加入 B 的 `claims`；B `claim_files(["src/c.ts"])` 后 `src/b.ts` 仍在 `claims` 里。
4. A `release` 或结束回合 → B 下一步收到 `src/api/x.ts is free now — "A" (cA) released it.`，B 的等待清空，后续状态块不再有等待行。

## 11. 后续可做（未排期）

前端占用 / 等待可视化（需新协议事件）；会话级占用（跨多轮）；`bash` 层改动追踪；子代理写入归属父对话。
