# `@app/acp` — App 内置 ACP 多 Agent 组件

独立 workspace 包：把 Claude Code、Codex、Antigravity（`agy acp`）、Kimi Code CLI（`kimi acp`）等 ACP Agent 封装成 App 的内置工具能力。它**不是 MCP 服务器、不需要单独 daemon**；App 只在组合根创建 `AcpComponent`，并用 `createAcpToolsPlugin` 把 8 个 `acp_*` 工具注册进引擎 `ToolRegistry`。

```text
App server (main.ts)
  └─ new AcpComponent({ dataDir: data/acp })           独立组件包（自有 @agentclientprotocol/sdk 依赖）
       ├─ AcpComponent.execute(tool, args, { defaultCwd })   ← App 工具注册插件直接调用
       ├─ GatewayManager（队列/并发/深度/循环/cwd/审批/账本）
       ├─ ACP runner（每任务一个 worker 进程，raw session/update 归一化）
       └─ 127.0.0.1 随机端口私有回调服务（仅 ACP worker 的 delegate-mcp.mjs 使用）
```

## 导出 API

```ts
import { AcpComponent, ACP_TOOL_DEFINITIONS, type AcpToolResult } from "@app/acp";

const acp = new AcpComponent({ dataDir: "D:/app/data/acp" });
acp.toolDefinitions; // 8 个工具元数据（静态，可在 init 前注册）
await acp.init();    // 懒初始化也可：首次 execute 会自动 init
const res: AcpToolResult = await acp.execute("acp_start", { agent: "claude", prompt: "hi" }, { defaultCwd: "D:/app" });
await acp.dispose(); // 取消运行中任务、清理 worker 进程树、关闭私有回调服务
```

主要文件：

| 文件 | 作用 |
| --- | --- |
| `src/component.ts` | `AcpComponent`：懒初始化、直接工具分发、私有 loopback 回调服务、配置自动预置 |
| `src/tools.ts` | `ACP_TOOL_DEFINITIONS`（`acp_list_agents`/`acp_start`/`acp_wait`/`acp_status`/`acp_cancel`/`acp_list_tasks`/`acp_approvals`/`acp_respond`）、`summarizeTask`、参数解析 |
| `src/manager.ts` | `GatewayManager`：任务队列、并发、最大深度、循环拒绝、父工作区 cwd 约束、取消级联、审批策略、事件归一化、账本 |
| `src/runner.ts` | 单任务 ACP 生命周期：spawn → initialize → (authenticate) → session/new（注入 delegate MCP）→ prompt/cancel → 清理 |
| `src/server.ts` | 私有 loopback HTTP：`/v1/tasks`、`/v1/approvals` 等，给 delegate-mcp.mjs 回调；主令牌 + 每任务 delegate token |
| `src/delegate-mcp.mjs` | 零依赖 stdio MCP 桥（`list_agents`/`call_agent`/`task_status`/`task_wait`/`task_cancel`），注入给 ACP worker 实现互调 |
| `src/dialects.ts` | `dialect: "antigravity"`：agy 大写工具字段归一化、`agy.security.warning` 权限警告提取 |
| `src/presets.ts` | 本机探测器与 profile 生成：`claude`（claude-agent-acp）、`codex`（codex-acp）、`agy`（agy acp）、`kimi`（kimi acp） |
| `src/registry.ts` | 官方 ACP Registry 拉取/平台 target/profile 生成（npx/uvx/`--binary`） |
| `src/config.ts` / `store.ts` / `types.ts` / `errors.ts` | `data/acp/config.json` 归一化、原子 JSON 写、类型 |

## 工具行为

- `acp_start`：异步启动任务并立即返回 `{ task: { id, status, ... } }`；`cwd` 缺省使用宿主传入的 `defaultCwd`（App 对话/子代理的工作区根）；相对 `cwd` 也相对 `defaultCwd` 解析。
- `acp_wait`：最多等待 `limits.waitMaxSec`（≤90s，默认 85s），返回 `{ task: { status, outcome, result, pendingApprovals, events?, nextCursor?, moreEvents?, ... } }`。
- `outcome`：`queued/running → pending`，`done → succeeded`，`error → failed`，`cancelled → cancelled`。
- 工具级失败不抛异常：`execute` 返回 `{ text: "Error: ...", isError: true }`，宿主映射为引擎 `textResult(..., true)`。
- `acp_approvals` / `acp_respond`：审批 ask 策略阻塞等待；`deny` 自动拒绝/取消，`allow` 自动批准；first-answer-wins，重复回应/无效 option 返回错误。

## 数据目录

`AcpComponent({ dataDir })` 保存：

- `config.json`：profiles、limits、token（组件主令牌，仅内部用）。首次加载且 profiles 为空时会自动探测并写入 `claude`、`codex`、`agy`、`kimi`、`opencode` 中本机可用的 profile（已有 `config.json` 非空时也会在内存里自动并入本机检测到但未配置的 profile，不覆盖手动配置）（`seedDefaultPresets:false` 可关闭）。
- `tasks.json`：任务账本快照（启动时 stale running → error）。
- `approvals.json`：审批历史（启动时 stale pending → cancelled）。

App 中 dataDir 固定为 `resolve(config.dataDir, "acp")`，即 `D:\app\data\acp\`；`APP_ACP_DATA_DIR` 只影响独立使用组件 API 时的默认目录。

## 权限与安全边界

- 每个 ACP worker 进程只通过 `mcpServers` 环境拿到本任务的一次性 `ACP_GATEWAY_DELEGATE_TOKEN`；回调 HTTP 仅绑定 `127.0.0.1` 随机端口。
- delegate token 只能访问自己及子孙任务、不能回应审批；任务结束/取消后立即失效。
- 循环检测（祖先链含目标 agent 直接拒绝）、maxDepth 3、子任务 cwd 必须位于父任务工作区内、取消/超时级联子孙任务。
- worker 与 App 同 OS 用户运行，无系统级沙箱；高风险 Agent 请使用 `permissionPolicy: "ask" | "deny"`。

## 模型路由（magpie）

- **Claude Code / Codex**：可用 `magpie claude <model>` / `magpie codex <model>` 连接到 magpie 本地网关，组件无需额外 env 即自动继承；引擎无需重启即可跟随 magpie 切换模型。也可在 profile 中配置 `ANTHROPIC_API_KEY` 或 `CODEX_API_KEY`/`OPENAI_API_KEY`（后者自动/手动配 `authMethodId: "api-key"`）。
- **Agy**：`agy login`（或 `--no-browser`），或在 profile env 配 `GEMINI_API_KEY` 并设 `authMethodId: "gemini-api-key"`，或使用 `agent-platform`。
- **Kimi Code CLI**：在终端执行 `kimi login`（或 `kimi acp --login`）完成登录；profile 默认 `kimi acp`、无需也不要配置 `authMethodId`（Kimi 返回的 `login` 是 terminal 类型认证方式）。

## 测试

```bash
npm run test -- packages/acp
```

`src/component.test.ts` 使用 `test-fixtures/mock-agent.mjs`（纯 JS、通过 `@agentclientprotocol/sdk` 的 `agent()` 实现 ACP stdio server，支持 sleep/permission/agy-rich/delegate）验证：工具定义、任务启动/等待/状态、审批、取消、错误包装、Agent 间 delegate MCP 互调、默认 cwd。`presets.test.ts` / `registry.test.ts` 覆盖预设与注册表；`apps/server/src/modules/chat/runtime-support.test.ts` 覆盖 App 侧工具注册插件。
