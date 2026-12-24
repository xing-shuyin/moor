# 对话彻底删除 + 项目/对话归档

- 日期：2026-12-16
- 状态：已实现
- 涉及层：protocol / server / web / docs

## 1. 背景与目标

用户希望删除即彻底清理（尤其是带子代理的对话），同时为想保留的内容提供归档能力。确认后的语义：

- **彻底删除**：仅指对话。删除对话时同步彻底清理其子代理（运行中先中止并等待收尾，再删转录与记录）、收件箱、待办等数据；删除项目仍只是从侧栏移除项目记录，不删磁盘文件与对话。
- **归档**：对话和项目都支持归档。归档内容从活跃侧栏隐藏，在「归档」面板中可查看、取消归档或彻底删除。

## 2. 不做什么（范围边界）

- 不删除磁盘上的项目文件夹。
- 归档不改变对话/项目的原有数据与消息内容；归档面板不内嵌打开对话阅读（取消归档即可回到侧栏打开）。
- 不改变其他位置（设置、定时任务、文件等）的删除交互。

## 3. 方案

- **数据与协议**（`packages/protocol/src/index.ts`）：
  - `Conversation.archivedAt?: number`、`Workspace.archivedAt?: number`；旧数据缺省即未归档。
  - `UpdateConversationInput` 增加 `archived?: boolean`；新增 `UpdateWorkspaceInput { name?, archived? }`（`PATCH /api/workspaces/:id` 复用）。
- **服务端**：
  - `ConversationsService.update` 处理归档/取消归档，仅归档变化时不改 `updatedAt`，避免侧栏/列表按活动时间跳序。
  - `WorkspaceService.update` 统一处理重命名与归档状态（`rename` 委托给它）。
  - 彻底删除：`ConversationsService.remove` 先移除 `conversations.json` 条目与转录文件，再依次 `await` 删除监听器；`main.ts` 的监听器改为 `async`，先 `await subagents.removeForConversation(id)`，再清理 inbox/todos。`SubagentManager.removeForConversation` 先 abort 运行中的子代理，等待其 `done` 收尾后再删除 run 记录、转录并持久化，避免收尾阶段回写导致“删了又出现”。
- **前端**：
  - `Sidebar.tsx`：活跃列表过滤 `archivedAt` 的对话与项目；已归档项目仍算作对话的归属项目，避免其对话泄露到「其他」；悬浮按钮与右键菜单新增「归档 / 归档项目」；底部新增「归档」按钮与数量角标。
  - `ArchiveModal.tsx`：分「已归档项目」「已归档对话」两段，提供取消归档与删除；删除沿用原位二次确认（确认态图标变对勾并变红）。
  - `App.tsx`：归档/取消归档 API 调用；当前活跃对话/项目被归档时切回空白/切换项目；活跃项目选择器、打开项目弹窗、定时任务表单仅使用未归档项目；归档面板由侧栏底部按钮打开。
  - `Icon.tsx` 注册 Lucide `Archive`；新增 `styles/42-archive.css`。

## 4. 备选方案与取舍

- 归档做成侧栏顶部分组：会让侧栏在归档多时变长；采用独立归档面板更安静。
- 项目删除连带删对话：用户明确要求项目删除仍只移出记录、彻底删除仅针对对话，未采用。

## 5. 风险与边界情况

- 运行中的子代理并发收尾/通知：先删父对话元数据再清理，`notifyParent` 检查父对话不存在即退出；abort 后等待 `done` 再删 run/转录。
- 归档当前项目时：清空当前活跃对话，`refreshWorkspaces` 自动切到下一个未归档项目。
- 刷新页面恢复会话时跳过已归档对话/归档项目下的子代理视图。

## 6. 验证计划

`npm run typecheck`、`npm test`（新增 ConversationsService 归档/彻底删除测试、WorkspaceService 归档测试）、`npm run build`；浏览器手动检查归档面板、取消归档与二次确认删除。

## 7. 实施记录（实现后补充）

已按方案实现并同步更新根 `README.md` 与 `design/2026-12-16-sidebar-inline-delete-confirm.md` 关联交互说明。
