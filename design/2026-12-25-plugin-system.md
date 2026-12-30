# 插件系统（Plugin System）

- 日期：2026-12-25
- 状态：定稿（可进入阶段 1 实施）
- 涉及层：`protocol` / `server` / `web` / 新增 `packages/plugin-sdk` / `docs`
- 前置文档：`docs/design-philosophy.md`、`docs/README.md`、`design/2026-12-16-migrate-selected-features-from-pi-web-ui.md`（其中曾明确暂不迁插件体系）
- 原项目参考：`data/auto-runs/auto_b6baada1f62b/work/`（原 pi-web-ui 的 `plugin-sdk/`、`plugin-registry/`、`docs/archive/architecture-plugins.md`）

> 落盘核对说明：本文在评审优化稿基础上，对照当前仓库实际代码复核了引擎接口、Web 插槽、Express 版本、HTTP 鉴权与事件总线，修正了 `PromptComposer` 同步契约、`rightpanel.tabs` 元数据边界、Express 5 路由通配语法、鉴权模型与事件订阅来源等细节，具体见 §3.2、§3.5、§3.6、§3.8、§3.10。

## 1. 背景与目标

当前项目从原项目（pi-web-ui）迁移时明确跳过了插件体系。现在补齐插件支持，要求符合当前项目的三条核心设计原则：**高内聚、低耦合、统一**（微内核引擎、八端口纯核心、单一组合根 `main.ts`、协议先行、能力通过端口/注册表组合而非侵入核心）。

当前代码库其实已具备四层现成扩展机制，只是尚未收口为一个面向外部插件的宿主：

| 层 | 现有扩展机制 | 代码位置 |
| --- | --- | --- |
| 引擎内核 | 微内核 DI：`PluginDef`（`id` / `requires` / `apply`）、`ctx.provide/get`、`ctx.inject`、`ctx.effect`（注册清理函数，随插件卸载自动回收）、`ctx.onDispose`、依赖拓扑与循环检测 | `packages/engine/src/kernel/host.ts`、`kernel/types.ts` |
| 工具 / 提示词 / 拦截 | `ToolRegistry.register`（返回注销函数）、`ToolRegistry.use(middleware)`、`createMcpBridgePlugin` 的外部工具桥接范式、会话装配 `buildSessionToolset` 的 `extraPlugins` 参数（`session-toolset.ts:234`）、会话级 `PromptComposer.addSlot`（同步 `render`，见 `packages/engine/src/runtime/prompt-composer.ts`） | `packages/engine/src/runtime/tool-registry.ts`、`plugins/mcp-bridge.ts`、`runtime/prompt-composer.ts`、`apps/server/src/modules/tools/session-toolset.ts:170` |
| 服务端模块与通信 | 模块化目录（`service.ts` + `routes.ts` + `index.ts`）、构造函数注入、`EventBus`（`publish(ServerEvent)` / `subscribe`，单源 WS 事件分发且监听器异常隔离）、`WsHubHooks.onClientMessage` 非会话 WS 消息通道、`registerRoutes` 集中挂载路由 | `apps/server/src/infra/events.ts`、`ws/hub.ts:13`、`http/app.ts`、`main.ts:178` |
| Web 界面与输入框 | 声明式插槽 `Slot` / `SlotProvider` / `SlotEntry`（注释已写明 “future plugins”）、`composer-registry.ts`（`SlashCommandSource` 已预留 `"plugin"`、`registerMentionProvider`）、主题 CSS token（`--bg`、`--accent` 等） | `apps/web/src/slots.tsx`、`App.tsx:1113`、`features/chat/composer-registry.ts` |

`slots.tsx` 已定义的 9 个 `SlotName`（其中 5 个已挂载，其余 4 个为类型预留）：

- **已挂载（一期支持，但注意各槽位语义边界，见 §3.8）**：`topbar.primary`（`TopBar.tsx`）、`bottombar`（`StatusBar.tsx`）、`composer.actions`（`ChatView.tsx`）、`rightpanel.tabs`（`RightFilesPanel.tsx`）、`file.preview.toolbar`（`FilePreviewPane.tsx`）。
- **类型已声明但尚未渲染 `<Slot>`（一期不开放）**：`message.actions`、`leftpanel.sections`、`contextmenu.file`、`contextmenu.message`。

原项目中值得保留的思想只有三个：

1. **代码与状态分离**：插件代码目录与数据目录分开，删除/升级插件不丢配置与状态。
2. **manifest 声明 + 权限（permissions）门控**：未声明能力的字段在门面对象上根本不存在；且运行时注册项受 `manifest.contributes` 白名单约束。
3. **代次（epoch/generation）防迟到污染**：热重载或禁用后，旧实例在途异步回调返回的注册项必须立即注销或拒绝（原项目 issue #1116 的教训）。

目标（可验证）：

- 在 `<dataDir>/plugins/<id>/` 放入符合规范的插件目录，即可在插件管理面板看到它、查看其权限与贡献清单、启用/禁用/重载它；代码与配置分离存放。
- 插件能贡献：**AI 工具**（进入统一工具注册表，走统一审批/只读/deferred 管线）、**HTTP 接口**（挂载在 `/api/plugins/<id>/hooks/*`）、**服务端↔前端事件通信**（下行统一走 WS `ServerEvent`，上行复用 HTTP `hooks/*`）、**提示词片段**（进入会话级 `promptComposer`）、**Web 插槽 UI**、**斜杠命令与 `@` 提及**。
- 禁用或热重载插件后，其工具、HTTP 路由响应、提示词片段、前端插槽、斜杠命令、事件订阅、样式、定时器/监听器全部干净消失，不残留、不影响其他插件和主服务。

## 2. 不做什么（范围边界）

一期明确不做，避免重走原项目「大 host 对象 + 平行 UI 框架 + 重生态」的覆辙：

- **不迁移原项目的插件生态与市场**：不做远程插件市场下载/评分、不做 `c1` 式伪造会话 id 的嵌入对话、不做原项目的 Shadow DOM `kind: toggle/input/progress` JSON 微件协议。
- **不做原项目的长生命周期扁平 `host.xxx` 上百方法接口**：插件拿到的是按权限裁剪、按域分组的窄门面。
- **不做无隔离的本机任意代码沙箱承诺**：Node 进程内插件本质上拥有当前用户权限，一期信任模型是「本机用户显式安装的本机扩展」（与 VS Code 本地插件相同）；权限（permissions）用于**显式声明、UI 展示确认与门面能力裁剪**，不是抵御恶意代码的硬安全边界。
- **不支持插件修改引擎内核或八端口**：`packages/engine` 保持零 npm 依赖、零改动，不为插件新增端口或内核钩子；不允许插件覆盖引擎内置 `kernel` / 核心服务 token。
- **不支持插件自由 import 宿主内部模块或跨插件直接 import**：插件之间只通过显式声明的事件 topic 解耦通信。
- **一期不支持插件私有 npm 依赖的动态安装**：插件发布产物必须是自包含单文件 bundle。
- **一期不新增独立主题系统**：插件样式必须复用宿主 CSS 变量 token。

## 3. 方案

### 3.1 总体架构与目录约定

核心思路：**插件系统本身只做「发现 → 校验 → 激活 → 副作用登记 → 失效回收」，不认识聊天、React 或具体业务；具体能力由各现有模块提供薄适配器（bridge）。**

```text
packages/plugin-sdk/                # 纯类型 + defineServerPlugin/defineClientPlugin 辅助（零运行时依赖）
apps/server/src/modules/plugins/
  ├── index.ts                      # 对外只暴露 createPluginManager / registerPluginRoutes 的装配函数
  ├── manifest.ts                   # 读取 manifest.json、Zod 校验、engines 版本、permissions 与 contributes 一致性检查
  ├── manager.ts                    # 扫描、启用/禁用、重载、单插件串行锁、故障隔离、状态快照、lifecycle 事件广播
  ├── instance.ts                   # 单个插件实例：epoch 代次、AbortController、Disposer 栈、closed 状态、effect
  ├── host-facade.ts                # 按 manifest.permissions 与 contributes 裁剪出 PluginHost 门面（唯一构造处）
  ├── storage.ts                    # plugin-data/<id>/ 下的私有 KV/JSON 存储（原子写 + 路径防穿越）
  └── bridges/
      ├── session.bridge.ts         # 常驻会话 PluginDef：工具差量增删 + promptComposer 槽位（统一注入 tools / promptComposer）
      ├── http.bridge.ts            # /api/plugins/<id>/hooks/* 固定入口精确分发、大小限制、错误包装
      └── events.bridge.ts          # 插件 emit → EventBus；插件 on 订阅 EventBus 白名单类型事件

apps/web/src/plugins/
  ├── loader.ts                     # 拉取已启用插件清单 + 监听 lifecycle 事件 → 带 ?e=<epoch> 动态 import client bundle
  ├── runtime.ts                    # 调用客户端 activate(ctx)，管理 Disposer 栈、epoch 过滤与迟到注册回收
  ├── client-registry.ts            # 外部插件的 SlotEntry 与订阅（供 CombinedSlotProvider 合并）
  └── host-context.tsx              # 向插件暴露只读环境快照、WS 插件事件订阅与 notify 桥接
```

磁盘布局（遵循 `config.dataDir`，不写工作区，不污染仓库）：

```text
<dataDir>/plugins/<id>/             # 代码与 manifest（可随时删除/替换）
  ├── manifest.json
  ├── server.mjs                    # 可选：服务端入口，单文件自包含 ESM bundle
  └── client.mjs                    # 可选：浏览器入口，单文件自包含 ESM bundle
<dataDir>/plugin-data/<id>/         # 数据与配置（停用/升级/删代码后保留）
  └── kv.json                       # 插件私有 KV（插件也可自行在 storage 目录组织文件，但推荐统一走 KV）
```

> 物理分目录原因：避免「重装/覆盖插件目录即覆盖用户数据」的风险，使「替换代码」与「清除数据」在文件系统层面天然互不误伤。
>
> **运行位置约定（易踩坑）**：运行时只从 `<dataDir>/plugins/<id>/` 动态 import 插件代码，仓库里的源码目录（如 `plugins/qq/`、`examples/plugins/*`）不在加载路径里；`/api/plugins/install` 只是把源码目录复制过去，热重载（disable/enable/reload）也只重读该副本。改源码后必须停用 → 重新安装或复制覆盖 → 重载。

插件打包约定：

- `server.mjs` 与 `client.mjs` **必须各自是单文件自包含 ESM bundle**（`external` 仅允许 Node 内置模块或浏览器内建 API）。
- 单文件 bundle 既避免客户端相对 chunk 越界白屏，也让服务端和浏览器的热重载 ESM 缓存击穿只需在入口 URL 追加 `?e=<epoch>`。
- 客户端自定义样式通过 `ctx.ui.injectStyle(cssText)` 注入 `<style data-plugin="<id>">`，返回幂等 `DisposeFn` 并在插件卸载时自动移除；禁止往全局注入无清理的 `<link>`。

### 3.2 数据与协议（`packages/protocol` + `packages/plugin-sdk`）

遵循「协议先行」：跨前后端传输的类型与 Zod schema 放 `packages/protocol/src/plugin.ts` 并从 `index.ts` re-export；纯插件开发接口放 `packages/plugin-sdk`。为保持 `plugin-sdk` **零运行时依赖**（避免浏览器加载插件时把 zod 运行时也拉进去），`plugin-sdk` 对 `@app/protocol` **只做 `import type`**。

```ts
// packages/protocol/src/plugin.ts
export const PLUGIN_PERMISSIONS = [
  "tools",            // 注册 AI 工具
  "prompt",           // 注入提示词片段
  "http",             // 注册插件 HTTP 路由（受本机/同源防护约束，见 §3.10）
  "events",           // 订阅宿主白名单事件 + 向前端推送 plugin 事件
  "storage",          // 读写私有 KV / 配置
  "ui:slots",         // 注册 Web 插槽
  "ui:commands",      // 注册斜杠命令 / @ 提及
  "ui:notify",        // 调用宿主 toast / 系统通知（遵循用户声音与通知设置）
] as const;
export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

/** 一期开放挂载的 5 个槽位（与 slots.tsx 实际渲染点严格对齐） */
export const SUPPORTED_PLUGIN_SLOTS = [
  "topbar.primary",
  "bottombar",
  "composer.actions",
  "rightpanel.tabs",
  "file.preview.toolbar",
] as const;
export type PluginSlotName = (typeof SUPPORTED_PLUGIN_SLOTS)[number];

// Schema 单一真源：只写 Zod schema，TS 类型一律 z.infer 推导，严禁手写第二份 interface 导致类型漂移
export const PluginManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/), // 同时必须等于目录名（由 manifest.ts 校验）
  name: z.string().min(1).max(80),
  version: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/), // 数字元组比较，不引第三方 semver 库
  description: z.string().max(500).optional(),
  engines: z.object({ keel: z.string().min(1).optional() }).optional(), // 形如 ">=0.1.0" / "^0.1.0"，对照 APP_VERSION
  permissions: z.array(z.enum(PLUGIN_PERMISSIONS)),
  contributes: z.object({
    tools: z.array(z.object({
      name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/),
      description: z.string().min(1),
      readOnly: z.boolean().optional(),
      exposure: z.enum(["direct", "deferred"]).optional(),
    })).optional(),
    commands: z.array(z.object({
      name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/),
      description: z.string().min(1),
    })).optional(),
    slots: z.array(z.object({
      slot: z.enum(SUPPORTED_PLUGIN_SLOTS),
      align: z.enum(["start", "center", "end"]).optional(),
      title: z.string().optional(),
      icon: z.string().optional(),
    })).optional(),
  }).optional(),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>; // id 正则约束注释：/^[a-z0-9][a-z0-9-]{1,48}$/

export const PLUGIN_STATUSES = ["disabled", "loading", "active", "error"] as const;
export type PluginStatus = (typeof PLUGIN_STATUSES)[number];
export const PluginInfoSchema = z.object({
  id: z.string(),
  manifest: PluginManifestSchema.nullable(), // 解析失败时保留 null + error，列表仍展示坏目录
  enabled: z.boolean(),                      // 持久化在 data/plugins-state.json
  status: z.enum(PLUGIN_STATUSES),
  epoch: z.number().int().nonnegative(),     // 每次激活 +1（服务端唯一递增）；前端 client bundle URL 用它防缓存
  hasServer: z.boolean(),
  hasClient: z.boolean(),
  error: z.string().optional(),              // 最近一次激活/运行错误摘要（截断 ≤ 2000 字符）
  tools: z.array(z.string()),                // 当前已生效工具全名（如 plugin__gh__issues）
});
export type PluginInfo = z.infer<typeof PluginInfoSchema>;

// ServerEvent 联合类型新增分支（packages/protocol/src/index.ts:791 起的联合类型）：
// | { channel: "plugin"; pluginId: string; epoch: number; type: string; payload: unknown }
// 其中系统保留生命周期事件：pluginId = "*", type = "lifecycle",
// payload = { id: string; status: PluginStatus; epoch: number }
// 注意 pluginId: "*" 为系统保留值，普通插件禁止 emit type === "lifecycle"（host-facade 拦截）。
```

**`manifest` 一致性校验规则（`manifest.ts`）**：

- **类型单源纪律**：`PluginManifest` / `PluginInfo` 的 TS 类型只从 Zod schema 通过 `z.infer` 推导（如上），`plugin-sdk` 用 `import type { PluginManifest, PluginInfo } from "@app/protocol"` 引用；`ServerEvent` 的 `plugin` 分支也用同一个 `PluginStatus` 来源，不重复声明字符串联合类型。
- `contributes.tools` 非空但 `permissions` 不含 `"tools"` → 校验失败（标 `error`）。
- `contributes.commands` 非空但 `permissions` 不含 `"ui:commands"` → 校验失败。
- `contributes.slots` 非空但 `permissions` 不含 `"ui:slots"` → 校验失败。
- `contributes.slots[].slot` 若不在 `SUPPORTED_PLUGIN_SLOTS` 内 → 校验失败并提示该槽位尚未在一期开放。
- 工具 `name` 与命令 `name` 校验 `^[a-zA-Z][a-zA-Z0-9_-]{0,48}$`（防止工具名特殊字符破坏 function-calling 协议）；`tools[].name` 不允许重复。
- `engines.keel` 校验读取**单一可信的宿主版本号源 `APP_VERSION`**（`apps/server/src/config.ts:7`，当前 `"0.1.0"`；该常量同时驱动 `/api/health` 返回的版本号）。`manifest.ts` 直接 `import { APP_VERSION } from "../../config.js"`，**不在 manifest.ts 硬编码版本号，也不要去运行时 `readFile` 仓库根 `package.json`**（打包后 cwd/相对路径不可靠，而 `APP_VERSION` 是项目既有的版本真源）。

管理接口（统一在 `registerPluginRoutes(app, manager)` 挂载；**必须在 `http/app.ts` 的 `app.use("/api", ...404)` 兜底之前注册**，即放进 `main.ts:178` 的 `registerRoutes` 回调中）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/plugins` | 列出所有已发现插件（含 disabled / error），直接返回 `PluginInfo[]`（与前端 loader 契约一致） |
| `POST` | `/api/plugins/install` | body `{ sourcePath }` 安装本地插件目录（禁止位于 `pluginsDir` 内或与目标目录重叠），返回最新 `PluginInfo[]` |
| `POST` | `/api/plugins/reload-scan` | 重新扫描 `<dataDir>/plugins/` 目录，恢复已持久化启用的插件并返回最新 `PluginInfo[]` |
| `POST` | `/api/plugins/:id/enable` | 启用并激活插件（已启用则幂等返回） |
| `POST` | `/api/plugins/:id/disable` | 停用并完整回收该插件全部副作用 |
| `POST` | `/api/plugins/:id/reload` | 重读 manifest 与代码，递增 `epoch` 重启实例（同时推送 `lifecycle` 事件驱动前端重载） |
| `POST` | `/api/plugins/:id/data/clear` | 清除插件数据目录 `<dataDir>/plugin-data/<id>/`（要求插件未处于 active 状态，否则返回 `409`；不存在返回 `404`；前端仅在停用插件上显示按钮并二次点击确认） |
| `GET` | `/api/plugins/:id/client.mjs` | 只读静态下发插件前端单文件 bundle（带 `Content-Type: text/javascript; charset=utf-8`） |
| `ALL` | `/api/plugins/:id/hooks/*` | 插件业务 HTTP 端点（权限 `http`，与管理路由物理隔离）。**注意项目是 Express `^5.3.0`**（见 `apps/server/package.json:14`），Express 5 基于 path-to-regexp v8，裸 `*` 或 `*` 通配写法非法，实现时使用 `/api/plugins/:id/hooks/{*splat}` 或 `app.use("/api/plugins/:id/hooks", ...)` 挂子中间件，并同时兼容请求恰好落在 `/hooks`（无尾斜杠）的情况 |

### 3.3 生命周期与副作用回收（`instance.ts`）

`PluginInstance` 是**唯一**持有服务端插件运行时状态的地方：

1. **Disposer 栈 + 统一幂等 `DisposeFn` 返回值**：与引擎 `PluginContext.effect` 同名同语义。所有注册类方法（`tools.register`、`prompt.addSlot`、`http.handle`、`events.on` 等）均**返回幂等的 `() => void` 注销函数**（多次调用只执行一次清理），同时自动登记进实例的 `disposers` 栈。插件既可提前主动注销某个临时监听/工具，也可由实例卸载时统一逆序回收。
2. **代次（`epoch`）、关闭标志（`closed`）与实例级 `AbortController`**：
   - 每次激活分配单调递增 `epoch`（只由 `PluginManager` 激活流程分配并递增，插件自身不可写），并创建 `abortController`。
   - 内部 `addDisposer(d)` 若在 `closed === true` 时被迟到异步回调调用，则**立即执行 `d()`**，保证零残留。`effect(d)` 若传入异步清理函数，实例卸载时通过 `Promise.allSettled` 等待并忽略单个清理错误。
3. **统一状态守卫 `instance.guard`（内聚收口，唯一允许判断 `closed` 并操作 disposer 的地方）**：
   - 域代码与门面都**不写散落的 `if (closed)` 生命周期分支**，而是统一调用 `instance.guard(register)`（同步返回幂等 `DisposeFn` 的包装器）：
     - 若已 `closed`：不执行 `register`，直接返回 `noopDispose`；
     - 若未 `closed`：执行 `dispose = register()`，将其包装为幂等函数（内部 `executed` 标志保证手动调用或实例卸载最多执行一次），压入实例 Disposer 栈（栈内与外部拿到的是同一个幂等包装，先手动调用后卸载时第二次调用立即变 no-op），返回该包装函数。
   - `instance.effect(d)`（对应插件主动调用的 `ctx.effect`）复用同一 `addDisposer` 幂等包装逻辑；`host-facade` 和 bridge 中除 `instance` 外的文件**禁止直接读改 `instance.closed`**（只读访问 getter 仅允许在确需拒绝非注册型动作如 `emit`/`storage.get` 时使用，或同样包一层 `instance.runIfActive(fn)`）。
4. **门面注册方法的标准流水线（三层各司其职，见 §3.4）**：`参数/白名单断言（域内） → instance.guard(() => bridge.register(...))`。三层之间通过参数传递，不互相反向依赖。
3. **卸载顺序（`deactivate()`）**：
   - ① `closed = true` 并 `abortController.abort()`（阻断后续新注册、外发事件与在途可中止任务）；
   - ② 逆序执行 `disposers`（`Promise.allSettled` 收集错误，单个抛错不影响后续清理）；
   - ③ 从 `PluginManager` 活跃表、各 bridge handler map 中移除（bridge 内部表项的注销函数也在 `disposers` 中，保证同一步内闭环）；
   - ④ 更新状态并广播 `lifecycle` 事件。整个过程加**单插件互斥锁**（`queue = queue.then(op, op)`）。
4. **单插件故障隔离**：`activate` 抛错只把该插件标为 `status: "error"` 并记录截断后的 `error`，照常执行一次逆序清理。
5. **优雅关闭**：宿主 `main.ts` 的 shutdown 流程中 `await pluginManager.disposeAll()`，放在关闭 MCP / 断开 WS 之前。

### 3.4 Host 门面（`host-facade.ts`）

`host-facade.ts` 是**唯一**按权限把各域组装成 `PluginHost` 对象的地方，但它**不是上帝对象**：域逻辑（参数格式断言、`contributes` 白名单断言、字段转换、调 bridge）分别收在各域自己的 builder 函数里（可放 `host-facade/` 目录下的 `tools-domain.ts`、`prompt-domain.ts` 等纯工厂函数，或集中在 `host-facade.ts` 但每个域 builder 独立纯函数），`buildHostFacade` 本身只是一张「`manifest.permissions` → 挂载哪个域对象」的映射表，**内部不出现 `closed` 判断、不直接操作 disposer 栈、不写业务实现细节**。

**权限与白名单边界规则（统一且明确）**：
- `permissions` 决定「域对象在门面/客户端上下文上是否存在」；未授权字段根本不挂载。
- **`manifest.contributes` 强白名单只作用于三类声明式贡献**：`tools.register` 的 `name`、`commands.registerSlash` 的 `name`、`slots.mount` 的 `slot`（后端与前端各自按 manifest 校验 `slots.mount` 槽位名 + `align` 可选合法性）。这三类会在启用确认弹窗中展示给用户，因此运行时注册项必须与展示清单严格一致（例如插件工具名称必须命中 `contributes.tools[].name`，不允许悄悄多注册工具）。
- **其余域（`http.handle`、`prompt.addSlot`、`events.emit`/`on`、`storage.*`、mention provider）不做 `contributes` 路径/槽位 ID 白名单**：只要求对应 `permission` 存在，外加各自的参数格式与边界校验（如 `http` path 归一化、`events.emit` 的 `type` 不能为 `"lifecycle"`、key 白名单正则）。避免用一张填不全的表卡住合法的动态接口注册。
- 客户端 `ClientPluginContext` 使用同一套规则（`ui:slots`/`ui:commands` 校验 `contributes`，`events`/`ui`/`context` 只校验 `permissions`）。

```ts
// packages/plugin-sdk/src/index.ts（类型签名示意；ServerPlugin 与 ClientPlugin 并列导出）
export type DisposeFn = () => void;

export interface ServerPlugin {
  activate(host: PluginHost): void | Promise<void>;
}

export interface PluginToolDef {
  /** 必须出现在 manifest.contributes.tools 中 */
  name: string;
  description?: string;       // 可选覆盖；缺省用 manifest 声明的 description
  readOnly?: boolean;         // 若提供，必须与 manifest 一致或为 false（禁止把声明为只读的工具改成写工具）
  parameters: Record<string, unknown>; // JSON Schema object
  execute(args: Record<string, unknown>, execCtx: { signal: AbortSignal }): Promise<unknown>;
}

export interface PluginHttpRequest {
  method: string;
  /** 去掉 /api/plugins/<id>/hooks 前缀后的相对精确路径，如 "/ping" */
  path: string;
  query: Record<string, string | string[]>;
  body: unknown;
  headers: Record<string, string>; // 仅白名单 headers（content-type、authorization 之外的普通自定义头按需裁剪，不透传 cookie）
}

export interface PluginHttpResponse {
  status?: number;             // 默认 200
  body?: unknown;              // 对象默认 JSON 序列化
  headers?: Record<string, string>; // 黑名单过滤 set-cookie、content-security-policy 等敏感响应头
}

export interface PluginHost {
  readonly manifest: Readonly<PluginManifest>;
  readonly epoch: number;
  /** 实例级取消信号：插件停用或重载时触发 abort */
  readonly signal: AbortSignal;
  /** 登记清理函数，插件停用时逆序执行 */
  effect(dispose: () => void | Promise<void>): void;

  // 按 permissions 条件存在：
  readonly tools?: {
    /** 仅允许注册 manifest.contributes.tools 已声明的 name；自动加命名空间 plugin__<id>__<name> */
    register(def: PluginToolDef): DisposeFn;
  };
  readonly prompt?: {
    /**
     * render 接收引擎传入的只读会话输入（同步返回字符串或 undefined）：
     * sessionId 即会话 id（透传 PromptComposeInput.sessionId），cwd 为该会话工作目录（可能为空）。
     */
    addSlot(
      id: string,
      render: (ctx: { sessionId: string; cwd?: string }) => string | undefined,
      opts?: { priority?: number }, // 对应 PromptSlot.priority（数值越小越靠前），而非 order
    ): DisposeFn;
  };
  readonly http?: {
    /**
     * 一期仅支持精确路径匹配（参数放 query/body，避免正则 ReDoS 与路由歧义）：
     * path 必须以 "/" 开头（如 "/ping"），禁止包含 ".."，会归一化去掉末尾 "/"（根路径 "/" 除外）。
     */
    handle(
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      handler: (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse,
    ): DisposeFn;
  };
  readonly events?: {
    /** 发给前端（包装为 channel: "plugin" 的 ServerEvent，自动带 pluginId 与当前 epoch） */
    emit(type: string, payload: unknown): void;
    /** 订阅宿主白名单 ServerEvent 类型（按 event.channel 或 event.type 过滤，不暴露裸 EventBus 全量控制权） */
    on(source: PluginEventSource, cb: (e: unknown) => void): DisposeFn;
  };
  readonly storage?: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
  };
  readonly log: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
}

/** 宿主白名单事件源（对齐 packages/protocol/src/index.ts 的真实 ServerEvent 结构） */
export type PluginEventSource =
  | "chat:turn_end"       // channel === "chat" 且 event.type === "turn_end"（真实事件名见 protocol:786）
  | "schedules:changed"   // channel === "schedules"
  | "interaction:changed"; // channel === "interaction"
```

> 说明：仓库的 `EventBus`（`infra/events.ts`）是**纯 `ServerEvent` 管道**（`publish(ServerEvent)` / `subscribe(listener)`），并不存在名为 `"conversation"` / `"turn_end"` / `"interaction"` 的独立事件发射器；因此 `events.on(source, cb)` 的合法值改为上表的白名单联合类型，由 `events.bridge.ts` 订阅 `EventBus` 后按 `channel` + `event.type` 过滤转发（`turn_end` 是 `ChatEvent` 的 `type`，不是顶层 `channel`）。插件不能通过 `events` 向聊天流伪造事件。

### 3.5 AI 工具与提示词接入（完全复用现有管线）

#### 常驻会话桥接 `PluginDef`（工具与提示词统一桥接）

将工具与提示词合并在一个 `bridges/session.bridge.ts`（替代分散的 tools/prompt 两个文件，因为二者共享同一个会话宿主 scope）：

- **命名空间与工具全名**：`ToolRegistry.register` 按 `def.name` 原样存取（`tool-registry.ts:127` 不会自动拼接 `namespace`），因此 bridge 显式传入 `name: \`plugin__${pluginId}__${toolName}\``、`namespace: \`plugin__${pluginId}\``，保证对外工具全名精确为 `plugin__<pluginId>__<name>`（与 MCP `mcp__<serverId>__<tool>` 风格一致），既不双下划线也不重名。注意 `ToolRegistry.register` 遇到同名工具会直接 `throw Duplicate tool registration`，差量更新桥接器需保证先注销旧同名工具再注册新工具。
- **一个常驻桥接 `PluginDef`**：`id: "external-plugins-session-bridge"`，由组合根 `main.ts` 创建，通过新增的可选参数 `extraToolPlugins?: readonly PluginDef[]`（或命名更通用的 `extraSessionPlugins`，因同时含 prompt 槽位）透传给 `turn-toolset.ts` → `buildSessionToolset` 的 `extraPlugins`（`session-toolset.ts:234`）。
- 桥接插件 `apply(ctx)` 内分别注入两个**会话级**服务：
  - `ctx.inject(["tools"], ...)`：拿到当前会话的 `ToolRegistry`（与 `mcp-bridge.ts` 完全同构），订阅 `PluginManager` 的实例变更通知做**差量增删**（记录 `Map<toolFullName, DisposeFn>`，`ToolRegistry.register` 返回注销函数）。会话销毁（`ctx.onDispose`）时注销订阅与所有已注册工具。
  - `ctx.inject(["promptComposer"], ...)`：从会话 scope 的 `ctx.get("promptComposer")` 拿到 `PromptComposer`（注意 `createPromptComposerPlugin()` 在 `session-toolset.ts:175` 中**按会话 scope 创建**，不是全局单例——所以提示词槽位也必须通过 `ctx.inject` 在每个会话 scope 内各自 `addSlot`，不能往一个全局对象上注册）。
- **同步 `PromptComposer` 契约**：`PromptSlot.render(input: PromptComposeInput): string | undefined` 是**同步函数**（`packages/engine/src/runtime/prompt-composer.ts`），`compose` 也是同步执行。因此：
  - 插件的 `prompt.addSlot` `render` 回调**只支持同步返回 `string | undefined`**（类型签名已在上文改好）；
  - 桥接器为每个已启用的 prompt 槽位调用 `composer.addSlot({ id: "ext:<pluginId>:<slotId>", priority: opts?.priority ?? 100, render: (input) => ... })`，`render` 内调插件回调并传入 `{ sessionId: input.sessionId, cwd: input.cwd }` 快照；若插件返回非字符串或抛错，捕获后记 `warn` 并返回 `undefined`（绝不让一个坏 prompt 卡死整个系统提示词组装）。
  - `input` 自带 `sessionId` 与 `cwd`，**天然按会话隔离，无需任何模块级可变「当前会话」变量**。
- **白名单强校验**：运行时若尝试注册未在 `manifest.contributes.tools` 中声明的工具名，门面层直接拒绝并记 `warn`，确保启用前弹窗展示的权限清单与实际暴露能力完全一致；`readOnly` 与 `exposure` 以 manifest 声明为上限。
- **子代理一致性**：检查 `subagents/service.ts` 调用 `buildSessionToolset` 处是否同样透传 `extraSessionPlugins`：子代理会话同样通过 `ctx.inject` 挂载桥接，统一走 `approval` 中间件与 `readOnly` 门控（若子代理刻意只读，则由现有 mode-gate 拦截非只读工具，不需要桥接器特判）。
- **上下文膨胀保护**：工具默认 `defaultExposure: "deferred"`（配合 `tool_search` 按需加载），仅当 `manifest.contributes.tools[].exposure === "direct"` 时直接暴露。
- **信号合并**：`instance.signal`（插件停用 abort）与 `execCtx.signal`（对话/工具中止 abort）在桥接层合并后传给插件 `execute`：若运行环境 Node ≥ 20（`AbortSignal.any` 原生可用）直接用 `AbortSignal.any([execCtx.signal, instance.signal])`；否则用一个 10 行的本地 helper（任一 signal abort 即 abort 合并 controller，并清理监听）兜底，避免对宿主 Node 小版本做强假设。

### 3.6 HTTP 与 WS 事件通信

- **前端 → 插件服务端**：
  - 在 Express 上只注册**一次**固定路由（Express 5 兼容写法：`app.all("/api/plugins/:id/hooks/{*splat}", handler)`，同时处理 `/hooks` 本身或改用 `app.use` 挂在 `hooks` 前缀下转发），按当前活跃 `instance` 的 `Map<"METHOD /normalizedPath", handler>` **精确路径匹配**分发（参数通过 `query` / JSON `body` 传递，一期不支持 `:param` 动态段）。
  - 插件未启用、未声明 `http` 权限、实例未激活或路径未命中时统一返回 `404`（停用时不区分「不存在」与「未开放」，减少信息泄露面）。
  - `main.ts:178` 中 `registerRoutes` 先于 `http/app.ts:40` 的全局 `/api` 404 兜底执行，因此只要把 `registerPluginRoutes(app, manager)` 放进该回调即可；同时注意 `http/app.ts:24` 全局 `express.json({ limit: "4mb" })` 已先解析 JSON body，`http.bridge.ts` 在此基础上再对插件请求体大小做更严限制（如序列化后 > 2MB 返回 `413`），不重复装 body-parser。
- **插件服务端 → 浏览器**：`host.events.emit(type, payload)` 经 `events.bridge.ts` 发出 `{ channel: "plugin", pluginId, epoch, type, payload }` 到 `EventBus.publish`；系统级 `lifecycle` 事件复用同一 `channel: "plugin"`（`pluginId: "*"`）。
  - **`shouldDeliver` 必须显式同步修改**：`apps/server/src/ws/delivery.ts` 里 `SERVER_EVENT_SCOPE` 是 `Record<ServerEvent["channel"], EventScope>` 穷尽映射——只要 `protocol` 给 `ServerEvent` 加了 `channel: "plugin"`，`npm run typecheck` 会立刻报 `delivery.ts` 缺 `plugin` 键（这正是仓库刻意设计的穷尽检查）。在该文件中补 `plugin: "broadcast"`（无 `conversationId` 的全局广播，前端按 `pluginId` + `epoch` 自行过滤）。同时全局搜索 `event.channel` 的 switch 穷尽断言处一并补 default。
- 前端收到 `plugin` 事件后，由 `host-context.tsx` 按 `pluginId` + 当前活跃 `epoch` 过滤分发（旧 `epoch` 直接丢弃）；`loader.ts` 单独订阅 `pluginId === "*"` 且 `type === "lifecycle"` 的事件驱动 client bundle 自动挂载/卸载/热重载（同时保留初次 `GET /api/plugins` 兜底，避免 WS 尚未连上时漏掉初始启用状态）。

### 3.7 持久化与配置

- **启用状态**：独立存 `data/plugins-state.json`（结构 `{ version: 1, plugins: { [pluginId]: { enabled: boolean } } }`），新发现插件**默认不启用（opt-in）**。
  - 仓库目前**没有 `infra/atomic-json` 模块**（`infra/` 下只有 `db/`、`errors.ts`、`events.ts`、`exec-env.ts`、`ids.ts`、`lock.ts`、`node-path.ts`）。`storage.ts` 与启用状态持久化共用一个文件内部实现（或抽在 `modules/plugins/json-file.ts` 私有辅助模块中）的原子写函数：写 `file.tmp` → `renameSync(tmp, file)`（`infra/db/migrate-legacy.ts:422` 已有同款模式），写前 `mkdirSync(dir, { recursive: true })`；进程内用 Promise 链串行化对同一文件的并发写，避免两个并发 `set` 相互覆盖 tmp 文件（tmp 文件名带随机后缀更稳妥）。
- **插件私有数据**：`storage.ts` 在 `data/plugin-data/<id>/kv.json` 维护 KV，key 严格校验 `^[a-zA-Z0-9._-]{1,128}$`。删除代码目录 `<dataDir>/plugins/<id>/` 不影响 `plugin-data/`；「清除数据」接口仅在插件未激活（或先执行停用并等待完成后）才删除该目录，防清理与写入竞态。

### 3.8 Web 端插件宿主（统一用现有插槽与注册表）

#### 加载与生命周期（服务端状态唯一权威 + 前端 reconcile）

前端插件生命周期**不做第二套独立状态机**，而是严格采用「服务端快照为唯一真源，前端幂等调和（reconcile）」：

1. **状态真源纪律**：
   - `epoch`、`status`、`enabled` 的唯一权威是服务端 `PluginManager`；**前端永不自行递增或计算 `epoch`，也永不维护一份乐观猜测的「启用状态」**。
   - WS 收到的 `{ channel: "plugin", pluginId: "*", type: "lifecycle" }` 只被当作**失效通知（invalidate）**（payload 内容不直接当真理，仅作触发信号），`loader.ts` 收到后（做 ~100ms 防抖合并突发连点）重新 `GET /api/plugins` 拉取全量 `PluginInfo[]` 快照。
   - 触发拉取不仅靠 WS：初次挂载必拉一次 + 每次管理面板用户操作（enable/disable/reload）后都直接调用同一个 `refreshAndReconcile()` 函数重新拉快照调和，保证即使 WS 尚未连上或漏掉事件，下一次拉取也会收敛一致。
   - **快照请求防乱序**：`loader.ts` 为每次发起的 `GET /api/plugins` 分配单调递增 `requestSeq`；响应返回时若 `requestSeq` 小于最近一次已处理的序号，直接丢弃（防止慢的旧请求后返回把新状态覆盖回去）。
2. **快照 diff 调和（`reconcile(next: PluginInfo[])`）**：目标集合 = `next` 中 `status === "active" && hasClient` 的项。`runtime.ts` 维护 `Map<pluginId, ClientInstanceHandle>`（只存 `{ epoch, abort, disposeAll, cleanups }`），对比：
   - 在旧 map 不在目标集合，或目标 `epoch` 与已加载 `epoch` 不一致 → 先本地卸载旧实例（`abort` + 逆序执行前端 Disposer 栈）；
   - 目标集合中新增或已卸载项 → 动态 `import(/* @vite-ignore */ \`/api/plugins/${id}/client.mjs?e=${epoch}\`)` 并执行 `activate(ctx)`（用并发防重 Map `loadingPromises` 防同一 `(id, epoch)` 并发重复 import 与激活）。
3. **迟到激活防护**：`activate` 是异步的，在它 `await` 期间快照又变了（用户快速停用）——`await activate(ctx)` 返回后必须重新比对当前目标快照里该 `id` 的 `epoch` 是否仍等于本次加载的 `epoch`；不等则**立即执行该实例已收集的全部前端 cleanup 并丢弃实例句柄**，绝不保留过期实例（与服务端 `instance.guard` 思想对称）。前端域方法内部同样使用一个共享的 `guardClient(instance, register)` 小助手统一处理 `closed` 拒绝、幂等包装与迟到立即清理。
4. **事件过滤**：插件业务事件 `{ channel: "plugin", pluginId, epoch, type, payload }` 到达前端时，`host-context.tsx` 只在 `epoch === 当前已激活实例的 epoch` 时分发给 `ctx.events.on` 订阅者（旧 `epoch` 直接丢弃）。业务 `emit` 的负载是数据传递通道（区别于 lifecycle 控制信号），按 `epoch` 匹配即可实时投递，无需每次拉 HTTP。
5. **渲染隔离**：`import` 失败、`activate` 抛错只写 `console.error`（并可选择调宿主 API 不回写状态，仅本地面板提示重试），绝不抛出未捕获错误导致 React 树崩溃；挂载进 `Slot` 的插件由 `<PluginSlotHost>`（含 React `ErrorBoundary` + `try/catch`）包裹，单插件异常只显示「插件渲染失败」占位，绝不白屏。

#### 客户端门面 `ClientPluginContext`（命令式挂载 + 事件闭环）

```ts
export interface ClientPlugin {
  activate(ctx: ClientPluginContext): void | Promise<void>;
}

export interface ClientPluginContext {
  readonly pluginId: string;
  readonly epoch: number;
  readonly signal: AbortSignal;
  effect(dispose: () => void | Promise<void>): void;

  /** 权限 ui:slots：仅允许挂载 manifest.contributes.slots 已声明且一期已开放的槽位 */
  readonly slots?: {
    mount(slot: PluginSlotName, m: {
      align?: "start" | "center" | "end";
      order?: number;
      /** 元数据：用于清单展示与图标提示；注意 rightpanel.tabs 的图标按钮由插件 mount 自绘（见下） */
      title?: string;
      icon?: string;
      mount(el: HTMLElement): void | (() => void);
    }): DisposeFn;
  };
  /** 权限 ui:commands：桥接现有 composer-registry，拒绝覆盖内置命令 */
  readonly commands?: {
    registerSlash(def: {
      name: string;
      description: string;
      hint?: string;
      run(ctx: { args: string }): string | void | Promise<string | void>;
    }): DisposeFn;
    registerMention(provider: {
      id: string;
      label?: string;
      search(query: string): Array<{ id: string; title: string; subtitle?: string; text?: string }> | Promise<Array<{ id: string; title: string; subtitle?: string; text?: string }>>;
    }): DisposeFn;
  };
  /** 权限 events：订阅服务端通过 host.events.emit 发来的同名事件（已按 pluginId + epoch 过滤） */
  readonly events?: {
    on(type: string, cb: (payload: unknown) => void): DisposeFn;
  };
  /** 权限 ui:notify：复用宿主 toast 与 notify.ts */
  readonly ui?: {
    notify(message: string, level?: "info" | "warn" | "error"): void;
    injectStyle(cssText: string): DisposeFn;
  };
  /** 只读环境上下文快照 + 变更订阅 */
  readonly context: {
    getSnapshot(): { activeConversationId: string | null; activeWorkspaceId: string | null; theme: string };
    subscribe(cb: () => void): DisposeFn;
  };
}
```

#### 斜杠命令与 `@` 提及桥接（已核对 `composer-registry.ts` 真实签名）

`composer-registry.ts` 现有函数**已经都返回幂等注销函数**（`registerSlashCommand`、`registerMentionProvider` 均内部判断 `map.get(key) === entry` 后删除），因此**无需修改 `composer-registry.ts`**，前端 bridge 直接把返回的注销函数交给 `ctx.effect` / 包装成 `DisposeFn` 返回即可。字段适配规则如下（全部已按源码对齐）：

- **斜杠命令**：`SlashCommandDefinition` 字段为 `{ name, description, argumentHint?, source, order?, run(ctx: SlashCommandContext): boolean | void | Promise<boolean | void> }`。bridge 映射：
  - `name` → `normalizeSlashCommandName` 后的名称（bridge 先用 `getSlashCommand(name)` 查重，已存在则拒绝覆盖并 `console.warn`）；
  - `hint` → `argumentHint`；`source: "plugin"`；
  - `SlashCommandContext` **自带 `args: string` 与 `notify(text, kind)`**！插件的 `run({ args })` 返回字符串或 `void` 时，bridge 对返回的非空字符串调 `ctx.notify(text, "info")` 展示结果，返回非 `false` 的 `true` 让宿主消费掉输入文本（若插件返回 `false` 则透传 `false` 保留输入框内容）。注意 `SlashCommandActions` 里没有 `insertText` 字段，一期不向插件暴露写输入框能力。
- **`@` 提及**：`MentionProvider` 字段为 `{ id, label, order?, search(query, ctx): MentionSuggestion[] | Promise<...> }`，`MentionSuggestion` 结构为 `{ id, providerId, providerLabel, title, subtitle?, icon?, ref?, text? }`。插件 `registerMention` 简化为传 `{ id, label, search(query) => Array<{ id, title, subtitle?, text }> }`（SDK 类型按此写，不暴露内部 `ComposerRef`），bridge 包装为完整 `MentionProvider`：补 `providerId` / `providerLabel`、把每项 `text` 填为插件给的插入纯文本（或 `title` 兜底）、`label` 默认填 `manifest.name`。`id` 加插件前缀或校验冲突，避免不同插件覆盖同名 provider。

#### 与 `SlotProvider` 的最小侵入接线及 `rightpanel.tabs` 的真实语义

- `SlotEntry`（`apps/web/src/slots.tsx:19`）的真实字段只有 `{ id, slot, align?, order?, hidden?, render: () => ReactNode }`——**`SlotEntry` 本身不含 `title` 或 `icon` 字段**，且 `<Slot>` 只是平铺渲染 `entry.render()`。
- 各槽位的实际容器情况（已核对代码）：
  - `topbar.primary`、`bottombar`、`composer.actions`、`file.preview.toolbar`：宿主渲染裸 `<Slot slot="..." />`（`FilePreviewPane.tsx:276` 等），插件 `mount(el)` 的 `el` 是插件自己的包裹节点，随便放按钮/文本即可。
  - **`rightpanel.tabs`（`RightFilesPanel.tsx:267`）**：它渲染在 `.right-tabs` 这一排**图标按钮容器**里，而右栏主体内容是 `tab === "files" | "git" | "terminal"` 固定三分支（`RightFilesPanel.tsx:12` 的 `export type RightTab = "files" | "git" | "terminal"`），**没有给外部 tab 内容面板的挂载容器**。因此一期对 `rightpanel.tabs` 的契约明确定义为：
    - 插件在 `rightpanel.tabs` 挂载的是一个**工具栏入口按钮**（例如点击后弹自己的 Modal/浮层，或打开自己的页面，或切换已有的 files/git/terminal 面板并附带动作）；`title` 用作按钮 `data-tip`/`aria-label` 提示（插件在 `mount(el)` 内用 `el` 上的 button 属性自绘），`icon` 一期仅作清单展示元数据，宿主不自动渲染 `icon`（避免维护一套字符串→图标组件映射）。插件可复用宿主已有的全局类名 `icon-btn sm` 保持视觉统一。
    - 若未来要支持「点击插件 tab 在右栏主体显示一块专属面板」，那需要给 `RightTab` 扩展动态 id 并加 `<Slot slot="rightpanel.panels" />`——**列入二期，不在一期做伪支持**。
- 在 `apps/web/src/plugins/client-registry.ts` 维护外部 `SlotEntry[]` 与 `subscribe`，条目 id 强制前缀 `ext:<pluginId>:`，`render` 闭包为每个挂载注册创建一次并保持引用稳定，内部返回 `<PluginSlotHost mount={m.mount} />`。
- `<CombinedSlotProvider>` 内部通过 `useSyncExternalStore` 合并内置 `entries` 与外部插件条目后传给原 `<SlotProvider>`。`App.tsx` 仅把 `<SlotProvider entries={slotEntries}>` 替换为 `<CombinedSlotProvider entries={slotEntries}>`（放在 `apps/web/src/plugins/combined-slot-provider.tsx` 导出，避免循环依赖），其余逻辑不动。
- 若插件尝试挂载未在 `manifest.contributes.slots` 声明的槽位或尚未开放的 4 个预留槽位，门面层直接拦截并输出 `console.warn`（注册返回 noop `DisposeFn`）。

### 3.9 插件管理 UI（复用设置弹窗体系）

- `apps/web/src/components/SettingsModal.tsx:39` 的 `SettingsSection` 联合类型（当前为 `"prompts" | "tools" | "approval" | "skills" | "mcp" | "magpie" | "collab" | "auto" | "shortcuts" | "sound"`）新增 `"plugins"`，并在 `NAV_GROUPS`（`:41`）添加 `{ id: "plugins", label: "插件", icon: ... }`（图标字符串需在 `Icon.tsx` 图标映射中存在，实现时确认或补一个 `Puzzle` 映射）；在弹窗主体按 `<McpPanel ... />`（`:961`）同模式挂载 `<PluginsPanel />`。
- 新增 `apps/web/src/components/settings/PluginsPanel.tsx` 与样式文件 `apps/web/src/styles/48-plugins.css`（当前 `styles/` 下最大编号为 `47-auto.css`，顺延为 `48-plugins.css`，并在全局样式入口导入；沿用 `.settings-*` 既有类）：
  - 列表展示名称、版本、状态徽标（已启用/未启用/加载中/错误）、描述、`tools` 生效列表；
  - 权限与 `contributes` 清单翻译为中文标签，启用前在通用 `Modal` 弹窗确认并如实说明「本机插件代码与主服务拥有相同运行权限」；
  - 操作：启用 / 停用 / 重载 / 重新扫描目录 / 展示 `<dataDir>/plugins/<id>/` 路径说明 / 清除数据（二次确认，调 `/data/clear`）；
  - 错误详情可展开查看。

### 3.10 安全边界、代码规范与依赖方向

- **本机 HTTP 真实暴露模型（重要修正）**：当前 `createHttpApp`（`apps/server/src/http/app.ts`）**并没有全局 token 鉴权中间件**，服务默认监听 `127.0.0.1`（`config.ts`），安全边界主要靠「回环绑定 + 本机信任」。因此：
  - 插件 `/api/plugins/:id/hooks/*` 与 `/client.mjs` 与宿主其他 `/api/*` 接口享有**同等的暴露级别**（不能说成「自动受全局 token 鉴权保护」）；
  - 为防止浏览器里其他恶意网页对本机 `127.0.0.1` 服务发起跨站请求（CSRF / DNS rebinding 调危险插件接口），插件路由中间件统一做 **Origin/Host 与 `Sec-Fetch-Site` 检查**：若请求带 `Origin` 头且其 host 与请求 `Host` 不一致（含 `Origin: null`），或 `Sec-Fetch-Site: cross-site`，拒绝返回 `403`；防护覆盖所有非 GET/HEAD 管理路由（install/enable/disable/reload/remove）、`/hooks/*` 与 `/client.mjs`（本机不带 Origin 的 curl/脚本不受影响）。
  - **生命周期与状态持久化加固**：`plugins-state.json` 中 `enabled: true` 的插件在服务端启动 `init()` / `scan()` 时自动恢复激活；`enable/disable/reload/install` 共用同一串行队列（内部路径调用 `scanInternal` 避免队列自死锁）；`activate()` 有超时（默认 15s）与竞态清理保护；插件禁用/重载/卸载时中止所有 inflight 工具调用并回收事件订阅与 HTTP handler；`storage` 在实例 dispose 后拒绝读写，单值 ≤256KB、key 数 ≤1000 且并发写串行化。
- **路径与代码加载安全**：`pluginId` 匹配 `^[a-z0-9][a-z0-9-]{1,48}$` 且必须等于所在目录名（防止目录叫 `a` 但 manifest 写 `b` 导致数据目录与权限名错位）；读取 `client.mjs` 与加载 `server.mjs` 前用 `realpathSync` 校验真实路径位于 `<dataDir>/plugins/<id>/` 目录内（防符号链接逃逸）；`client.mjs` 响应加 `Cache-Control: no-store`（配合 `?e=<epoch>` 双保险）。
- **请求/响应面收敛**：插件 HTTP handler 只收到解析后的 `{ method, path, query, body, headers }`（不透传原始 Express `req`/`res`/`next` 与 `cookie` 头），body 限制 ≤ 2MB；返回的 `headers` 过滤掉 `set-cookie`、`content-security-policy`、`strict-transport-security`、`access-control-allow-origin` 等敏感键，状态码限制在 `100–599` 合法范围（有效业务一般 `200–599`）。
- **依赖方向**：`packages/engine` 零改动；`packages/protocol` 仅增 Zod schema 与 `ServerEvent` 成员（同步更新 `delivery.ts` 穷尽映射）；`packages/plugin-sdk` 纯类型 + identity 函数，无运行时依赖；`main.ts` 为唯一组合根；每个源文件保持高内聚、易测试且控制在 600 行以内。

## 4. 备选方案与取舍

1. **整体搬回原项目 `plugin-sdk` + 长连接 host 桥** → 耦合高、热重载缓存难失效、违背薄宿主原则，**放弃**。
2. **共享宿主 React 实例写插槽** → 插件自带 React 会触发 invalid hook call 且升级受限，**选用 `mount(el) => cleanup` 命令式接口**（插件若自带 React，自行在 `mount` 内 `createRoot(el)` 并在 cleanup `root.unmount()`，复杂度封装在插件内部）。
3. **动态往 Express app 增删路由** → Express 栈累积与闭包泄漏，**选用固定 `/hooks` 入口 + 内部精确匹配 Map**。
4. **改 `packages/engine` 内核支持外部插件或把 `PromptComposer` 改成异步** → 违反纯核心与最小改动原则（`compose` 同步契约牵一发动全身），**选用 server 侧会话级 bridge `PluginDef` + 同步 prompt render**。
5. **一期支持远程市场 + zip 上传** → 非核心安全风险大，**一期仅本地目录扫描，二期再评估**。

## 5. 风险与边界情况

- **热重载旧模块残留**：单文件 bundle 约定 + 入口 `?e=<epoch>`；SDK 文档明确提示插件内部不要无参数动态 `import` 兄弟文件（否则 Node/浏览器模块缓存仍按旧 URL 命中）。
- **迟到异步注册**：`addDisposer` 在 `closed === true` 时立即执行注销函数；前端 `runtime.ts` 同理。
- **停用时在途工具调用**：合并 `execCtx.signal` 与 `instance.signal` 传给插件 `execute` 触发取消；桥接 `execute` 完成后若实例已 `closed` 仍把已完成结果交还引擎（避免破坏引擎当前 turn 消息配对），但后续新调用直接返回「插件已停用」错误结果。
- **同 id 并发操作**：`PluginManager` 内部按 `id` 维护 Promise 链串行化（`queue = queue.then(op, op)`，失败后链不断）。
- **命令冲突**：`registerSlashCommand` 前先检查现有命令列表（含内置与用户自定义命令）是否同名，同名则拒绝并记 `warn`；`composer-registry` 内部若按 `name` 存 Map 覆盖，bridge 必须前置拦截，绝不覆盖内置 `/help`、`/compact` 等。
- **WS 事件广播隐私**：`plugin` 频道为 `broadcast`，任何连到 WS 的客户端都会收到 envelope（含 `payload`）；一期插件不要在 `events.emit` 中推送口令/密钥等敏感字段（SDK 文档注明）；若未来需要按会话隔离的插件事件，再扩展 `event` 可选 `conversationId` + `SERVER_EVENT_SCOPE` 映射。
- **测试卫生**：所有单测与 E2E 使用 `mkdtemp(join(tmpdir(), "app-plugin-test-"))` 作为 `--data-dir` 与随机空闲端口，测完 `rm(..., { recursive: true, force: true })` 清理，绝不读写默认 `data/`（尤其不得触碰 `data/auto-runs/`）。

## 6. 验证计划（四阶段）

1. **阶段 1（契约与 SDK）**：
   - 新建 `packages/plugin-sdk`（登记进 workspace 与根 `typecheck`/`build` 脚本，遵循现有 `packages/*` 的 tsconfig 模式）；`packages/plugin-sdk` 若被 `apps/web` 与 `apps/server` 引用，需在两端 `package.json` 增加 workspace 依赖（浏览器侧只 `import type`，确保 Vite 不会打包它）。
   - `packages/protocol` 增加 `src/plugin.ts` 并在 `index.ts` re-export，补充 `ServerEvent` 的 `{ channel: "plugin"; ... }` 分支；同步修改 `apps/server/src/ws/delivery.ts` 的 `SERVER_EVENT_SCOPE` 加 `plugin: "broadcast"`，并全局检查 `channel` 穷尽 switch。
   - 验证 `npm run typecheck` 通过。
2. **阶段 2（服务端闭环）**：
   - 实现 `modules/plugins/`（含 `session.bridge.ts` 同时桥接 `tools` 与 `promptComposer`）与 `main.ts` 接线（`registerPluginRoutes` 放入 `registerRoutes` 回调、关停链路加 `disposeAll()`）、`turn-toolset.ts`（及 `subagents/service.ts` 若适用）透传 `extraSessionPlugins`；实现 Express 5 兼容的 `hooks` 固定路由与同源 `Origin` 校验、`client.mjs` 只读下发路由。
   - Vitest 覆盖：manifest 权限一致性校验（含 `z.infer` 类型与 schema 一致）、目录名与 id 不一致拒绝、`APP_VERSION` 引擎版本校验、`instance.guard` 迟到注册立即注销与返回的幂等 `DisposeFn` 手动调用后再卸载不重复清理、无 `contributes` 白名单域（`http`/`prompt`/`events`）按 `permissions` 正常注册且 `tools` 未声明名称被拒、`epoch` 迟到注册立即注销、并发锁串行化、工具桥跨会话差量更新与命名空间不双下划线、工具 `readOnly` 与审批不绕过、prompt `render` 同步返回且 `sessionId/cwd` 不串台、HTTP 精确匹配（`/hooks/ping` 不命中 `/hooks/ping2`）与停用返回 404、非同源 `Origin` 403、`client.mjs` 符号链接/`..` 防逃逸、storage 原子写并发不串写与 `plugin-data` 目录隔离。
3. **阶段 3（Web 闭环）**：
   - 实现 `apps/web/src/plugins/*`、`<CombinedSlotProvider>`（`App.tsx` 一行替换）与斜杠命令 / `@` 提及桥接（直接消费 `composer-registry` 现成的注销函数与 `SlashCommandContext.args`/`notify`）。
   - Vitest + jsdom（遵循仓库 web 测试现有配置）覆盖：插槽挂载/卸载 cleanup、ErrorBoundary 与 `mount` 抛错隔离不白屏、旧 epoch WS `plugin` 事件被丢弃、`lifecycle` 事件触发防抖重新拉 `GET /api/plugins` 并按服务端快照 reconcile（含乱序快照后到旧请求结果被丢弃——用单调递增请求序号只采纳最新一次拉取结果、`activate` 期间快照变化导致迟到激活立即自清理）、前端不本地自增 `epoch`、斜杠命令与内置同名被拒绝、`ui:commands` 的 `contributes` 命令名白名单校验、mention provider 停用后注销、`injectStyle` 标签回收。
4. **阶段 4（管理 UI + 示例 + E2E + 文档）**：
   - 实现「插件」设置面板（`PluginsPanel.tsx` + 样式文件按现有编号顺延）；
   - 在 `examples/plugins/` 提供 `hello-tools`（服务端：`echo` 只读工具 + `hooks/ping` + `emit` 事件 + `storage` 计数）与 `hello-panel`（前端：`bottombar` 挂载 + `/hello-plugin` 命令 + 订阅 `hello-tools` 或自身后端事件）两个最小示例及 esbuild 单文件构建脚本；
   - 跑通浏览器 E2E（系统临时 `data-dir` + 随机空闲端口）：放入目录默认不启用 → 面板确认权限启用 → 工具可被 AI 调用且走审批/工具列表、HTTP 可访问、插槽与命令出现 → 热重载后 `epoch` 递增、旧 UI 与旧工具消失且无重复 → 停用后工具/HTTP/插槽/命令/mention 全部失效 → 删除代码目录后 `plugin-data` 保留；
   - 通过 `npm run typecheck`、`npm test`、`npm run build`；
   - 同步更新 `docs/design-philosophy.md`（补外部插件桥接原则）、`docs/project-outline.md`（新增包与模块目录）、`docs/common-components.md`（`CombinedSlotProvider`、`PluginsPanel`）、`README.md`（插件使用与开发说明），并填写下节。

## 7. 实施记录

- [x] 阶段 1：协议与 SDK（已完成；`packages/plugin-sdk` 零运行时依赖、仅 `import type @app/protocol`；`packages/protocol/src/plugin.ts` 以 Zod schema 单源 `z.infer` 推导类型；`ServerEvent` 增加 `channel:"plugin"` 并在 `delivery.ts` 的 `SERVER_EVENT_SCOPE` 登记 `plugin: "broadcast"`，同步 `delivery.test.ts` 预期；`tsc --noEmit -p tsconfig.json` 通过）
- [x] 阶段 2：服务端核心与桥接（已完成；`modules/plugins/{manager,instance,host-facade,manifest,storage,json-file,routes,index}.ts` + `bridges/{session.bridge,http.bridge,events.bridge}.ts`；`main.ts` 在组合根创建 `PluginManager` 并通过 `ChatRuntime.extraSessionPlugins` 与 `SubagentManager.extraSessionPlugins` 透传会话桥 `pluginDef`，路由挂在 `/api` 404 兜底之前，优雅退出在 MCP/WS 关闭前执行 `disposeAll()`；Vitest `apps/server/src/modules/plugins/plugins.test.ts` 9 用例全部通过，覆盖 manifest/目录名/版本/开放槽位、guard 幂等与迟到清理、跨会话工具差量与提示词异常隔离、Origin 403/精确路径 404/敏感头过滤、opt-in/client.mjs 防逃逸/删除代码保留 plugin-data、JsonFile 并发原子写）
- [x] 阶段 3：Web 宿主（已完成；`apps/web/src/plugins/*` 实现 `ClientRuntime`（permissions 域裁剪、`guard` 迟到清理、`epoch` 过滤事件、`?e=<epoch>` 动态 import）、`PluginLoader`（`GET /api/plugins` 快照 reconcile 唯一真源、`requestSeq` 防乱序、WS lifecycle 120ms 防抖重拉）、`client-registry` + `CombinedSlotProvider`（`ext:<pluginId>:` 前缀、`PluginErrorBoundary` + 命令式 `mount(el)`）、命令桥（`contributes` 白名单、拒绝覆盖内置同名 slash、mention 注销）与 `ui.notify`/`ui.injectStyle`；`App.tsx` 仅将 `SlotProvider` 替换为 `CombinedSlotProvider`；Vitest `apps/web/src/plugins/plugins.test.ts` 5 用例全部通过）
- [x] 阶段 4：设置面板、示例与收尾（已完成；`SettingsModal` 新增 `plugins` 分区与 `PluginsPanel.tsx`、样式 `styles/48-plugins.css` 走宿主 token；`examples/plugins/hello-tools` 与 `hello-panel` 附 `examples/plugins/build.mjs`（esbuild 单文件自包含 ESM bundle）；`scripts/plugins-e2e.ts` 在系统临时目录与随机端口完成真实 Chrome headless E2E 并通过：opt-in 未启用 → 启用 → hooks ping → bottombar 徽标与 `style[data-plugin]` 挂载 → 停用后免刷回收 → 重载 epoch 递增 → 停用回收；同步更新 `README.md` 与 `docs/{design-philosophy,project-outline,common-components}.md`。验证汇总：`tsc --noEmit` 通过；`npm run build`（vite build）通过；`npm test` 1494 通过 / 3 失败均为既有环境相关失败（本机 `~/.claude/skills` 的 `find-skills`、`last30days` 被 skills 目录枚举测试扫入，与插件代码无关）；未执行 git commit）
