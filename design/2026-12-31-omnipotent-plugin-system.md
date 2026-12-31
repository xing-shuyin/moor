# 全流程可叠放与系统级热插拔插件内核（Omni Plugin System）

- 日期：2026-12-31
- 状态：已实现
- 涉及层：engine / protocol / plugin-sdk / server / web / docs

## 1. 背景与目标
现有外部插件（`modules/plugins/`）只桥接了 `tools`、`prompt`、`http`、`storage` 和白名单 `events` 与 6 个固定 `ui:slots`，系统核心流程与内置功能基本不可插拔。

目标（不推翻引擎八端口、零依赖、不建平行工具/提示词框架）：
1. **全流程覆盖**：外部插件可挂入提示词组装、上下文消息、临时消息、模型请求与流式 chunk、工具执行前/中/后、回合开始/结束、投递与插话、上下文压缩前后、会话事件落账、服务端 WS 事件发布、HTTP 请求中间件与任意扩展路由。
2. **插件叠插件**：所有管线钩子支持 `priority` 排序、链式传递（前一个的输出是后一个的输入）、短路拦截与显式 `next()` 包装；插件可声明 `dependencies`（依赖、前置启停与拓扑排序）与 `before/after` 排序提示；插件间可注册/调用命名服务（`host.services.provide/get`），上层插件可包装/替换下层插件贡献的工具与行为。
3. **原系统功能插件化、热插拔、直接改**：
   - 内置工具组（fs / shell / git(scm) / github / acp / mcp / memory / todo / schedule / skills / subagents / links / lsp / checkpoint / codemode 等）与服务端能力在 `SessionBridge` 中以“可替换模块”暴露，插件可包装工具定义/执行、禁用替换内置工具、或热替换宿主服务（`ServiceRegistry`：files / scm / memory / settings 等面向对象的代理装饰器）。
   - 内置会话插件（`buildSessionToolset` 生成的每个 `PluginDef`）纳入统一 Profile Patch 栈：外部插件通过 `host.features.patch(...)` 提交 `disable / replace / insert`，热增删即时写入所有后续会话并立即热重挂活跃会话的宿主桥接。
   - **源码热修改（Live Patch）**：插件可注册/更新 `eval` 沙箱函数或声明式覆写（工具包装器、HTTP 路由、事件拦截器、UI slot）而无需重装目录；`manage_plugin` 工具支持 `write_code`（直接写入插件目录并秒级热重载）与 `patch_runtime`（在线热补丁，不落盘立即生效）。
4. **前端全流程覆盖**：开放全部内置 `SlotName`（新增 `leftpanel.sections`、`contextmenu.file`、`contextmenu.message`、`message.actions`、`chat.empty`、`settings.panel`、`modal.overlay`、`global.overlay` 等），并新增 `host.pipeline`（前端发送消息、切换会话、渲染消息/工具结果前的插件拦截器）与 `host.commands.execute`（跨插件命令总线：插件注册命令、其他插件或用户调用）。

## 2. 不做什么（范围边界）
- 不改 `APP_PORTS` 八端口清单，引擎保持零 npm 运行时依赖。
- 不做进程级 VM 沙箱隔离：本机用户信任模型下，恶意代码已可通过 `bash` 执行，权限白名单用于能力裁剪、误操作防护与自省展示。
- 活跃回合中正在执行的工具调用不被强制杀死；热停用先阻止新调用并在安全边界摘除钩子，`instance.closedSignal` 通知可取消的异步任务。

## 3. 方案

### 3.1 核心：插件管线总线（PluginPipelineBus）
宿主级单例 `PipelineBus`（server `modules/plugins/pipeline.ts` + 前端 `apps/web/src/plugins/pipeline.ts`）：
- 按 `point` 维护按 `priority`（小者优先）+ 注册序排序的拦截器列表；`on(point, handler, { priority })` 返回幂等注销函数（统一经 `instance.guardDispose` 收口）。
- 三类执行语义：
  - `waterfall(point, value, ctx)`：每个处理器返回新 `value`（或 `undefined` 表示透传原值），支持 async。
  - `bail(point, value, ctx)`：任一处理器返回非 `undefined` 立即短路返回。
  - `around(point, value, next, ctx)`：中间件洋葱模型，插件可改写参数、调用/不调用 `next()`、改写或包装结果。
- 并发上限与超时保护（默认单次回调 15s，可配 `timeoutMs`），异常隔离策略：钩子抛错默认记录日志并放行原值（可用 `failClosed` 选项强制失败），绝不因单个插件损坏拖垮主引擎。

### 3.2 引擎挂载点（保持八端口与事件表类型）
在 `packages/engine/src/kernel/types.ts` 的现有 `WaterfallEventMap` / `BailEventMap` / `CoreEventMap` 内补充事件（不新增 ServiceMap 键，因此不触碰 `ports.test.ts` 的 ServiceMap 镜像）：
- `CoreEventMap` 增加：`turn:started`、`turn:ended`、`session:submit`。
- `WaterfallEventMap` 增加：
  - `model:request`（`{ sessionId, model, systemPrompt, messages, tools, thinkingLevel }`，在 `turn-loop.ts` 调 `transport.stream` 前过一遍）；
  - `model:response`（`{ sessionId, message }`，模型完成一步且重试结束后、落账前）；
  - `tool:after_exec`（`{ sessionId, toolName, callId, args, result }`，工具执行完落账前变换 `result`）；
  - `compaction:before`（`{ sessionId, trigger, summary, keptMessages }`）；
  - `turn:input`（`{ sessionId, text }` 提示词文本变换）。
- `BailEventMap` 增加：
  - `submit:before`（`{ sessionId, input, mode }` → `{ reject: true; reason: string }`，在 `submit` 最前端拦截）；
  - `turn:before_step`（`{ sessionId, step }` → `{ stop: true; reason }`）；
  - `compaction:before_exec`（`{ sessionId, trigger }` → `{ cancel: true }`）。
- `SessionBridge` 的常驻桥接 `PluginDef` 除了现有 tools/prompt 挂载外，在每个会话 `ctx` 上把引擎 waterfall/bail/emit 与宿主 `PipelineBus` 双向连接（会话 scope 自动随 ctx dispose 解绑，或过滤 `closedSignal`）。

### 3.3 插件叠插件与内置功能插件化
- **Manifest 扩展**（向后兼容，全部 optional）：
  - `permissions` 新增：`pipeline`（全流程钩子）、`features`（内置工具/Profile/服务热替换）、`network`（挂载应用级 HTTP 中间件/路由）、`fs:plugins`（读写自身/其他插件源码与热补丁）、`services`（跨插件服务总线）。
  - `contributes` 新增：`hooks`（声明式钩子描述，仅展示自省）、`routes`（HTTP 路由前缀声明）、`services`（声明对外提供的服务名）、`builtins`（计划包装/替换的内置工具名列表，仅自省与权限提示，不硬限制）。
  - 新增顶层 `dependencies?: Record<string, string>`、`optionalDependencies?: Record<string, string>`、`loadBefore?: string[]`、`loadAfter?: string[]`。
- **插件间依赖与叠放顺序**：
  - `PluginManager` 拓扑排序启用列表：先启被依赖方；`disable(A)` 时若 B 强依赖 A 则先级联停用 B 并提示；重新 `enable` 时自动恢复因依赖被级联停用的插件（记录 `cascadeDisabled`）。
  - 同一点位按 `priority` 排序，`dependencies` 中被依赖插件的同优先级钩子先执行；提供 `wrap` 型钩子让插件包装另一个插件注册的同名工具（`SessionBridge` 同名覆盖从“后者独占”升级为可链式 `tools.wrap` / `tools.override`）。
- **内置工具与功能热插拔（`host.builtins` + `host.features`）**：
  - `host.builtins`（权限 `features`）：
    - `list()`：返回当前桥接可见的内置工具名与描述；
    - `wrap(toolName, middleware, opts)`：所有会话的工具注册表上挂 `ToolRegistry.use` 中间件（只包装匹配 `toolName` 的调用），可改 args、跳过执行返回自定义结果、改 result——插件叠插件天然形成多层洋葱；
    - `disableBuiltin(names)` / `enableBuiltin(names)`：动态向所有会话的禁用守卫/ToolPolicy 注入或移除禁用名单（通过会话 `AgentSession` 可见钩子与 `ToolRegistry` 动态拦截实现即时生效）；
    - `overrideTool(def)`：以同名工具覆盖内置工具（包装 `ToolRegistry.get` 或动态替换注册表项，dispose 时自动恢复原工具）；
    - `patchProfile(patch)`：向会话 Profile 栈添加运行时 `ProfilePatch`（insert/disable/replace 引擎 `PluginDef`）。
  - `host.services`（权限 `services` 或 `features`）：跨插件命名服务注册表（`provide(name, impl)` 支持后来者用 `wrap(name, fn)` 装饰先前插件的服务；消费方 `call(name, method, ...args)`）。
  - `host.pipeline.on(point, handler, opts)`（权限 `pipeline`）：挂载上述全部引擎/宿主全流程钩子；另支持宿主专属点位：
    - `http:before`（Express 中间件，`around` 包装 `(req, res, next)`）
    - `ws:publish`（`EventBus.publish` 前 waterfall 改写或 bail 丢弃广播事件）
    - `transcript:append`（消息写入转录前 waterfall 改写或过滤）
- **HTTP 与动态路由热挂载**：`host.http.middleware(fn)` 与 `host.http.route(method, pattern, fn)` 挂载到 `/api/x/<id>/...` 动态分发器（避免 Express 路由表不可卸载问题——使用常驻前缀挂载 + 内部可热清空的注册表，支持 `:param` 参数与通配）。

### 3.4 在线源码热改（Live Patch）与工具扩展
- `manage_plugin` 扩展 action：
  - `install` / `enable` / `disable` / `reload` / `remove` / `list`（保留原行为）
  - `write_code`（`id` + `files: { "server.mjs": "...", "client.mjs": "...", "manifest.json": "..." }`）：直接写入 `pluginsDir/<id>/` 并热重载（先备份原文件到 `.bak-<ts>`，启用失败自动回滚备份）。
  - `hot_patch`（`id` + `patches: [{ point, code, priority? }]`）：把一段 JS 函数体字符串编译为插件上下文内的临时钩子函数（带独立 instance scope），立即生效、无需改文件；可 `clear_hot_patches` 清除。插件作者亦可直接在 `server.mjs` 中调用 `host.pipeline.on(...)` 实现同样效果。
- 支持文件监听自动重载（可选开启 `watch`）：`fs.watch` 监听已启用插件目录的 `server.mjs` / `client.mjs` / `manifest.json` 变化，防抖 300ms 自动 `reload` 并广播 lifecycle（前端无需刷新自动 reconcile）。

### 3.5 前端扩展
- `SUPPORTED_PLUGIN_SLOTS` 扩展为覆盖现有全部内置 Slot + 新增通用挂载点（保持 6 个旧点位名不变）。测试里旧的 `SUPPORTED_PLUGIN_SLOTS` 长度断言更新为新数量并断言向后兼容子集。
- `ClientHost` 新增（受 permissions 控制）：
  - `pipeline`（`ui:pipeline` 或 `pipeline`）：`on("prompt:submit" | "message:render" | "route:change", handler)`；
  - `commands.invoke(name, args)` 与 `commands.registerCommand(name, fn)`（权限 `ui:commands`）；
  - `ui.mountOverlay(mountFn)`（无需声明 slot 即可挂载全局浮层）。
- 接入点：`api.ts` 或 `ChatView` 提交前调用前端 `pipeline.run("prompt:submit")`（包装输入文本/附件）；`ws` 消息分发前允许插件 `onInboundEvent` 拦截（只读/变换副本）。

## 4. 备选方案与取舍
- 备选 A：推翻八端口、把 engine 改造成全动态 Cordis 服务注入机。放弃：违反 `docs/design-philosophy.md` 硬约束且 `ports.test.ts` 明确守护；采用在现有 `ctx` waterfall/bail 与宿主侧桥接扩展，影响面收在一处。
- 备选 B：直接 `app.get/post` 动态注册 Express 路由。放弃：Express 4/5 的路由栈移除内部路由脆弱；采用常驻动态分发器 + 内部可清理注册表，卸载 100% 干净。

## 5. 风险与边界情况
- 钩子死循环/递归：around 中间件链按快照执行，防呆计数；单次钩子超时默认 15s（HTTP/around 由调用方 signal 控制）。
- 热重载中间旧实例回调泄漏：所有注册强制 `instance.guardDispose`；闭包额外检查 `instance.closed`；前端按 `pluginId+epoch` 严格过滤。
- 回滚：`write_code` 失败恢复备份文件并重新加载旧版本。
- 并发安全：PluginManager 全部变更经串行 `enqueue` 队列；运行中 `PipelineBus` 读取快照数组，边遍历边注销安全。

## 6. 验证计划
- `npm run typecheck`、`npm run test`（含新增 pipeline、叠放/级联依赖、builtins wrap/override、Profile 热补丁、动态 HTTP 路由、ws 拦截、前端 slots/pipeline、write_code 回滚等单测）与相关 `test:it`、`npm run build`。
- 临时数据一律 `os.tmpdir()` 下 `mkdtemp`，测试后清理，不触碰默认 `data/`。

## 7. 实施记录
- 协议与 SDK：`packages/protocol/src/plugin.ts` 增加 5 个新权限（`pipeline`/`features`/`services`/`fs:plugins`/`ui:pipeline`）、16 个插槽（原 6 个全保留 + 原应用内 `message.actions` 等开放 + `chat.empty`/`sidebar.header`/`sidebar.footer`/`global.overlay` 等）、`dependencies`/`optionalDependencies`/`loadBefore`/`loadAfter` 与自省 `contributes.hooks/routes/services`；`packages/plugin-sdk/src/index.ts` 补齐 `host.pipeline`、`host.builtins`、`host.services`、`host.http.route/middleware`、`host.pluginStudio` 与前端 `commands.register/invoke`、`pipeline`、`ui.overlay` 类型。
- 引擎（八端口与零依赖不变，不新增 ServiceMap 键）：`kernel/types.ts` 扩展事件表；`kernel/host.ts` 与 `PluginContext` 新增 `mountPlugin` 子作用域运行时热挂载；`ToolRegistry` 新增 `replace`/`unregister`/`setDynamicDisabledProvider`；`turn-loop.ts` / `session.ts` 接入 `model:request`、`model:response`、`tool:after_exec`、`turn:input`、`submit:before`、`turn:before_step`、`compaction:before_exec`、`compaction:before`、`transcript:append` 与 `turn:started`/`turn:ended`/`session:submit` 事件（保持 `submit()` 同步启动 `startTurn` 相位切换不变，避免破坏现有同步断言）。
- 服务端：`PipelineBus`（waterfall/bail/around/waterfallSync + priority/拓扑 depth 排序 + 超时与 failClosed 策略）、`ServiceBus`（动态 Proxy 装饰链）、`MiddlewareBridge`（可热清空的 Express 分发器）、`SessionBridge` 扩展（连接管线总线、工具 wrap、动态禁用、Profile patch 与活跃会话 `mountPlugin` 热重挂）；`SessionToolset` 统一注入 `applySessionProfilePatches`；`PluginManager` 增加拓扑启用、级联停用与自动恢复、`writePluginFiles`（备份 + 热重载 + 失败回滚）、`applyHotPatch` 内存热补丁、文件 watch 自动重载；`manage_plugin` 支持 `write_code`/`hot_patch`/`clear_hot_patches`/`reload`/`introspect`。
- 前端：`ClientPipeline`/`ClientCommandBus` 接入 `prompt:submit`（ChatView 发送前）与 `ws:inbound`（ws.ts 分发前）；`runtime.ts` 支持 overlay 与命令总线；`SUPPORTED_PLUGIN_SLOTS` 对应挂载点接入 `Sidebar`（`sidebar.header`/`leftpanel.sections`/`sidebar.footer`）、`MessageItem`（`message.actions`）、`ChatView`（`chat.empty`）、`App`（`global.overlay`）；`PluginsPanel` 升级三标签管理器 + 管线自省条。
- 验证：
  - `npm run typecheck` 通过；
  - `npm run build` 通过；
  - 新增单测 `apps/server/src/modules/plugins/omni.test.ts`（8 项）、`apps/web/src/plugins/omni-runtime.test.tsx`（2 项）通过；原有插件测试（`plugins.test.ts` 更新槽位数断言）通过；`session.test.ts`/`turn-loop.test.ts`/`ports.test.ts` 通过；
  - 新增集成测试 `tests/integration/omni-plugins.itest.ts`（假模型网关驱动真实 `startApp`，覆盖 `model:request` 改写、`bash` 洋葱 wrap、在线源码热改热重载、运行时禁用/恢复内置 `bash`）与 `guards.itest.ts` 通过；
  - 临时目录全部使用系统 `os.tmpdir()` 下 `mkdtemp`，测试后自动清理，未写默认 `data/`；临时测试日志 `.tmp/vitest-full.log` 在收尾时删除。
- **真机全流程 E2E（2026-12-31 补测）**：
  - 新增常驻脚本 `scripts/omni-plugins-e2e.ts`（`npm run test:e2e:omni-plugins`）与可执行 magpie 替身 `scripts/e2e-magpie-stub.ts`（通过 `MAGPIE_BIN=<node.exe>` + `NODE_OPTIONS=--require` 拦截 `magpie serve` 子命令并把假网关写入隔离 `XDG_CONFIG_HOME`），跑在**独立子进程 CLI 服务端 + 真 Chrome（CDP Input 域）+ 真 HTTP/SSE 假模型网关**上；已登记进 `scripts/e2e-kit/run-all.ts`。
  - **42/42 断言通过**；原有 `npm run test:e2e:plugins`（17/17）也通过。
  - 真机测试当场发现并修复了 4 个真实缺陷：
    1. **隔离污染缺陷（严重）**：`scripts/e2e-kit/server.ts` 的 process 模式只传 `--data-dir` 而未传 `--plugins-dir`，`apps/server/src/main.ts` 虽从 CLI 构造了 `pluginsDir`，但 `startApp` 组合根重建配置时环境变量 `APP_PLUGINS_DIR` 未被屏蔽（同时 `startApp` 在传了 `options.dataDir` 但未传 `config.pluginsDir` 时也会继承宿主 `APP_PLUGINS_DIR`），导致隔离测试的插件写进默认 `data/plugins/`。已在 `start-app.ts` 强制隔离 `dataDir`（未显式指定 `pluginsDir` 时固定为 `<dataDir>/plugins`）并在 `e2e-kit/server.ts` 显式传 `--plugins-dir <dataDir>/plugins`。测试期间写入默认 `data/plugins/` 的临时目录已清理，`data/plugins-state.json` 未被污染（保持 `{"enabled":["qq"]}`）。
    2. **热补丁编译缺陷**：`manager.ts` 原先用 `new Function` 包裹一层 `async function` 字符串再执行，含引号/`return` 的代码体容易触发语法错误（真机中 `manage_plugin` 调用报 `Unexpected token ';'`）。改为直接 `new AsyncFunction("value", "next", "ctx", p.code)`，原生支持 `await` 与任意语句。
    3. **槽位挂载覆盖缺口**：`message.actions` 仅在 `canFork || canCopy` 时渲染、`modal.overlay` / `settings.panel` / `contextmenu.*` 插槽虽已声明但未挂进对应组件；已在 `MessageItem`（assistant actions 条常驻挂载插槽）、`Modal.tsx`（`modal.overlay`）、`SettingsModal.tsx`（`settings.panel`）、`context-menu.tsx`（`contextmenu.file` / `contextmenu.message`）补齐挂载点。
    4. **测试基建注释/选择器问题**：E2E 假插件类名误带点号前缀导致选择器不匹配（测试脚本侧修正）；测试页加载时 magpie CLI 额度接口 `/api/magpie/quotas` 在替身下 503 属预期（无真实账户），浏览器 4xx/5xx 断言排除了测试主动写入坏代码返回的预期 500，并断言无任何非预期 HTTP 错误与 0 未捕获异常。
  - 所有失败现场包（`.tmp/e2e/*omni-plugins*` / `*-plugins`）已清理；E2E 临时 `dataDir`、假网关、magpie 替身进程与 Chrome profile 由 `runE2E` 在 `finally` 中全部回收。
- **开发文档、专职提示词模板与在线打包分发（2026-12-31 补充，兼顾安装版与源码用户）**：
  - 新增完整手册 `docs/plugin-development.md`（覆盖 manifest 全字段、13 项权限、生命周期、全流程点位精确签名/返回值/同步约束、内置工具热插拔、服务总线叠放、HTTP/存储/前端 API、安装与热改 API 表、常见反模式；明确区分源码用户 `<dataDir>/plugins` 与安装版 `~/.moor/plugins` 路径差异，以及在线包/压缩包/GitHub URL/本地目录四种安装形态）。
  - 手册内嵌进安装版 SEA 二进制（`scripts/build-sea.mjs` 把 `docs/plugin-development.md` 加入 `assets` 键 `docs/plugin-development.md`；`plugin-docs.ts` 优先读 `node:sea` asset，源码环境回退读仓库 `docs/`，最后回退内嵌摘要）。`GET /api/plugins/docs/guide` 与 `manage_plugin({ action: "docs" })` 以及设置 → 插件「查看完整插件开发手册」弹窗均可直接查阅，无需访问仓库文件。
  - 新增内置提示词配置「插件开发（Plugin Dev）」`builtin:plugin-dev`（`modules/prompts/plugin-dev-prompt.ts` 单源，注册进 `DEFAULT_PROMPT_PROFILES`）：内置核心契约速查、安装版无源码意识、在线包/压缩包/GitHub URL 打包规范与 `action="docs"` 按需拉全文工作流；`manage_plugin` 的 `promptGuideline` 与其同源引用。
  - **在线打包插件安装**：`archive-codec.ts` 实现纯 Node 的 ZIP（中央目录解析 + deflateRawSync/inflateRawSync + CRC32）与 TAR/TAR.GZ（ustar/GNU longname/PAX）解码器，拒绝 Zip Slip、绝对路径、符号链接/硬链接与压缩炸弹（下载 50MB / 解压 200MB），不依赖外部 `tar` 命令（解决 Windows Git Bash GNU tar 不支持 zip 及路径盘符问题）；`archive-install.ts` 支持 HTTP(S) 直链、GitHub 仓库/tree 链接（自动 main/master）与本地压缩包，自动定位 manifest（根/单一顶层 wrapper/单一子目录），`installFromDir` 改为 `.staging` 临时目录原子替换与失败回滚。URL/压缩包安装默认启用（`enable:false` 可选关闭），本地仅传 `sourcePath` 保持原 opt-in 契约。
  - `manage_plugin` 新增 `action="package"`（用纯 Node `createZipBuffer` 打标准 `.zip` 分发包）与 `action="docs"`；`install` 支持 `url` 或压缩包 `sourcePath`。
  - 验证：`npm run typecheck`、`npm run build`、插件与 prompts 单测（`archive-install.test.ts` 覆盖 zip wrapper/tar.gz 平铺/HTTP URL 下载/`enable:false`/多 manifest 拒绝/内置模板与手册接口）、真机 `npm run test:e2e:omni-plugins`（42/42）全部通过；无残留临时解压目录。
