# Moor 插件开发手册（Omni Plugin System）

> 适用对象：外部插件作者（人类或 AI Agent），**同时适用于源码用户与安装版（单文件二进制 / 在线打包分发）用户**。
> 运行时加载位置：**`<pluginsDir>/<id>/`**（不是仓库里的 `plugins/` 或 `examples/plugins/`）。
> 包入口代码：纯 JavaScript ESM（`server.mjs` / `client.mjs`），**无需编译、无需 npm install**；若有 TypeScript 源码或 npm 依赖，**必须在发布前打包成单文件自包含 `.mjs`**（安装版用户的机器上没有源码仓库，也不保证安装了 esbuild/node_modules）。

---

## 0. 先分清你的使用环境（源码用户 vs 安装版用户）

| 维度 | 源码 / 开发环境用户 | 安装版用户（SEA 二进制，如 `install.sh` 安装） |
| --- | --- | --- |
| 可执行文件 | `npx tsx apps/server/src/main.ts` 或 `npm start` | `~/.moor/bin/moor`（Linux/macOS）或自定义 `BASE_DIR` 下的 `moor` |
| 插件目录（`pluginsDir`） | 默认 `<dataDir>/plugins`（例如 `<repo>/data/plugins`） | **默认 `~/.moor/plugins`**（即 `install.sh` 的 `$BASE_DIR/plugins`，**不是** `~/.moor/data/plugins`！） |
| 如何准确得知 `pluginsDir` | `manage_plugin({ action: "introspect" })` 返回 `pluginsDir`；或 `main.ts` 的 `APP_PLUGINS_DIR` | 同左（**不要凭猜测写死 `data/plugins`**） |
| 业务数据 / KV 存储 | `<dataDir>/plugin-data/<id>/` | `<dataDir>/plugin-data/<id>/`（安装版默认 `~/.moor/data/plugin-data/<id>/`） |
| 插件开发手册在哪 | 仓库 `docs/plugin-development.md` | **内嵌在二进制里**，通过 `manage_plugin({ action: "docs" })` 或 `GET /api/plugins/docs/guide` 直接读取（无需访问仓库文件） |
| 专用插件开发提示词 | 设置 → 系统提示词 → 提示词配置「插件开发（Plugin Dev）」（`builtin:plugin-dev`） | 完全相同（内置在 `settings` 的 `DEFAULT_PROMPT_PROFILES` 中，无需本地文件） |
| 运行插件的编译能力 | 开发者本机可能有 node/esbuild | 插件运行只加载 `.mjs`；分发包内**不要**放 TypeScript 源码当入口 |

---

## 1. 三种安装方式与打包规范（重点）

Moor 支持三种插件安装方式，作者发布插件时应至少保证其中一种（推荐同时提供**在线压缩包**和**本地目录**说明）。

### 方式 A：在线包 / 压缩包 / GitHub 链接（安装版用户的首选）
用户或 Agent 调用统一安装接口：

```http
POST /api/plugins/install
Content-Type: application/json

{ "url": "https://github.com/owner/repo" }
```
也支持 `{ "source": "<url或压缩包路径>" }` 或 `{ "sourcePath": "<压缩包路径>" }`：
- **支持的来源**：
  - HTTP(S) 直接压缩包链接：`.zip`、`.tar.gz`、`.tgz`（如 GitHub Release 资产 `https://github.com/owner/repo/releases/download/v1.0.0/my-plugin.zip`）。
  - GitHub 仓库主页链接：`https://github.com/<owner>/<repo>`（自动依次尝试 `main` 与 `master` 分支的 zip archive）或 `https://github.com/<owner>/<repo>/tree/<branch>/<subdir>`。
  - 本地压缩包文件路径：`D:\downloads\my-plugin.zip` 或 `/tmp/my-plugin.tar.gz`。
- **解压目录规则**（自动定位插件根）：
  1. `manifest.json` 在压缩包根目录 —— 直接作为插件根；
  2. `manifest.json` 在唯一的顶层 wrapper 目录内（如 GitHub 自动打包的 `repo-main/manifest.json`）—— 自动剥离 wrapper 目录；
  3. `manifest.json` 在唯一的子文件夹里 —— 自动定位该子文件夹；
  4. 若同一层级存在多个不同的 `manifest.json` —— 拒绝安装并提示精确链接（防止把 monorepo 多个插件打混）。
- **是否自动启用**：通过 `url` / `source` 或 `enable:true` 安装时**默认安装后立即启用**（`enable:false` 可保持停用）。返回 `201`（新装）或 `200`（覆盖更新）；若插件加载报错返回 `422` 并附带错误原因。
- **解压安全性**：纯 Node 内建 ZIP/TAR/TAR.GZ 解码（不调用外部 `tar`，跨平台一致），拒绝 Zip Slip（`..` 与绝对路径）、符号链接/硬链接、加密 ZIP；下载上限 50MB、解压上限 200MB / 10,000 文件。
- **覆盖升级保护**：同名插件已存在时先复制到 `.staging-*` 临时目录再原子替换，失败保留旧版本；活跃中的插件重新安装会自动先停用再覆盖并重新启用。
- **安装命令行速查（curl）**：
  ```bash
  curl -X POST http://127.0.0.1:8787/api/plugins/install \
    -H 'Content-Type: application/json' \
    -d '{"url":"https://github.com/you/moor-plugin"}'
  ```

### 打包成可分发的 ZIP（用内置 `package` 动作）
模型或作者可用内置工具一键把已安装或指定目录的插件打包为规范 zip（`manifest.json` 位于压缩包根）：

```
manage_plugin({ action: "package", id: "my-plugin" })                     # 从已安装插件打包
manage_plugin({ action: "package", id: "my-plugin", sourcePath: "/src/dir" }) # 从指定源目录打包
```
产物写到系统临时目录（或传 `outputDir` 指定目录），返回绝对路径。zip 内会自动排除 `node_modules`、`.bak` 备份文件与 `.staging` 垃圾。

**在线包发布检查清单**：
- [ ] 入口文件是 `server.mjs` / `client.mjs`（纯 JS ESM，不是 `.ts`）。
- [ ] 若用了 TypeScript 或 npm 库，已经打包/内联为自包含 `.mjs`（`client.mjs` 更不能 import Node 内置模块）。
- [ ] `manifest.json` 位于压缩包根或单一顶层目录内，`version` 已递增（方便用户覆盖升级）。
- [ ] 若声明了 `dependencies` 强依赖，依赖项的插件已在线可得或提前告知用户先装依赖。

### 方式 B：本地目录安装（源码开发者）
```http
POST /api/plugins/install
Content-Type: application/json

{ "sourcePath": "/abs/path/to/my-plugin" }
```
- 保持历史契约：只传 `sourcePath` 不传 `enable` 时**默认 opt-in 不自动启用**（传 `"enable": true` 或之后调 `POST /api/plugins/:id/enable` 启用）。
- 安装是**复制**目录到 `<pluginsDir>/<id>/`；之后改源目录不会自动同步到运行副本（除非重新安装或在线热改）。

### 方式 C：在运行副本上在线热改（任何用户都可用）
- 管理界面：设置 → 插件 → 管理与源码 → 「源码热改」（内置编辑器，保存即热重载，失败自动回滚）或「在线热补丁」（内存钩子，立即生效不落盘）。
- 工具 / API：`manage_plugin({ action: "write_code", ... })`、`PUT /api/plugins/:id/files`、`POST /api/plugins/:id/hot-patch`。

### 运行时目录结构（`manifest.id` 必须与目录名一致）
安装后每个插件落在 `<pluginsDir>/<id>/`（目录名必须与 `manifest.json` 的 `id` 完全一致）：
```
<pluginsDir>/<my-plugin>/
  manifest.json             # 必需：清单、权限、依赖与贡献声明
  server.mjs                # 可选：Node 服务端入口（默认导出 { activate(host) }）
  client.mjs                # 可选：浏览器入口（默认导出 { activate(host) }，纯浏览器 ESM）
  lib/                      # 可选：被入口相对 import 的辅助 .mjs/.js 模块（须在同插件目录内）
```

注意：
- 目录名匹配规则：`/^[a-z0-9][a-z0-9-]{1,48}$/`（小写字母/数字/连字符，2–49 字符，字母或数字开头）。压缩包内 wrapper 名不同没关系，安装器会自动重命名为 `manifest.id`。
- `client.mjs` 运行在浏览器里，**不能 import Node 模块或 npm 包**。

### 最小服务端 + 前端示例（纯手写 JS，零构建）

`manifest.json`：
```json
{
  "id": "hello-omni",
  "name": "Hello Omni",
  "version": "1.0.0",
  "description": "最小 Omni 插件示例",
  "permissions": ["tools", "http", "storage", "ui:slots", "ui:notify"],
  "contributes": {
    "tools": [{ "name": "say_hi", "description": "Say hi", "readOnly": true }],
    "slots": [{ "slot": "topbar.primary", "align": "end", "title": "Hello" }]
  }
}
```

`server.mjs`：
```js
export default {
  async activate(host) {
    host.tools.register({
      name: "say_hi",
      parameters: { type: "object", properties: { name: { type: "string" } } },
      async execute(args) {
        await host.storage.set("last", args.name || "world");
        return `Hi ${args.name || "world"}!`; // 可直接返回 string
      },
    });
    host.http.handle("GET", "/ping", () => ({ body: { ok: true } }));
  },
};
```

`client.mjs`：
```js
export default {
  activate(host) {
    host.slots.mount({
      slot: "topbar.primary",
      id: "hello-btn",
      align: "end",
      mount(el) {
        const btn = document.createElement("button");
        btn.className = "icon-btn";
        btn.textContent = "Hi";
        const onClick = async () => {
          const r = await fetch("/api/plugins/hello-omni/hooks/ping").then((x) => x.json());
          host.ui.notify("Server says ok=" + r.ok, "info");
        };
        btn.addEventListener("click", onClick);
        el.appendChild(btn);
        return () => { btn.removeEventListener("click", onClick); btn.remove(); };
      },
    });
  },
};
```

---

## 2. manifest.json 完整字段与权限

### 插件文档维护（强制约定）

**插件发生任何变动（代码、权限、工具、HTTP 路由、插槽、配置、数据格式等）都必须及时同步更新插件文档（插件目录内的 `README.md` / API 文档）。**
- 使用 `write_code` 或 `PUT /api/plugins/:id/files` 在线热改时，把更新后的 `README.md` 与代码文件放在同一个 `files` 对象里一起提交，避免代码变了但打包出去的文档还是旧的。
- 公开接口、权限或配置变化时递增 `manifest.version`；详细见 §12。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填，2–49 字符小写 kebab-case，与目录名一致 |
| `name` | string | 必填，显示名（≤80 字符） |
| `version` | string | 必填，语义化版本 `x.y.z`（可带 `-pre`） |
| `description` | string | 可选，≤500 字符 |
| `engines.moor` | string | 可选，支持 `"*"`、`">=0.4.0"`、精确 `"0.4.0"` |
| `permissions` | string[] | 必填，决定 `host` 上挂载哪些能力域（未声明权限则该域为 `undefined`） |
| `nodeModules` | string[] | 可选，声明允许静态导入的敏感 Node 内建模块（如 `["node:fs"]`）；未声明导入敏感模块会在激活前被拒绝（纯工具模块 `path/url/crypto` 等默认放行）。非安全沙箱 |
| `channel` | string | 可选，发布通道 `"stable"` / `"beta"` |
| `dependencies` | Record<string,string> | 强依赖：`{ "other-id": ">=1.0.0" }`。启用本插件会自动启用上游；停用上游会**级联停用**本插件，上游恢复时自动恢复 |
| `optionalDependencies` | Record<string,string> | 弱依赖：对方启用时排在其后加载，不强制启用对方 |
| `loadAfter` / `loadBefore` | string[] | 加载与钩子排序提示 |
| `contributes.tools` | Array | `{ name, description, readOnly?, exposure?: "direct"\|"deferred" }`；`host.tools.register` 只准注册在此声明的短名 |
| `contributes.commands` | Array | `{ name, description }`；`host.commands.registerSlash` 白名单（支持小写字母数字连字符） |
| `contributes.slots` | Array | `{ slot, align?, title?, icon? }`；`host.slots.mount` 必须挂载已声明的 `slot` |
| `contributes.locales` | Array | 本地化语言包贡献 `{ locale, label, dir?, priority?, host? }`（详见 §14）；`host: true` 向宿主界面贡献文案需 `i18n` 权限 |
| `contributes.hooks` | string[] | 自省声明：计划挂载的管线点位名（方便他人阅读与管理页展示） |
| `contributes.routes` | string[] | 自省声明：动态 HTTP 子路由 |
| `contributes.services` | string[] | 自省声明：向跨插件服务总线提供的命名服务 |
| `contributes.dynamicTools` | boolean | 设为 `true` 后允许 `host.tools.registerDynamic` 注册未在 `contributes.tools` 预声明的动态工具 |
| `contributes.capabilities` | `{ provides?, requires? }` | 自省声明：本插件提供 / 依赖的能力契约名（如 `["vector-store"]`） |

### 权限清单（基础 13 项 + Platform 2.0 新增 8 项，详见 §13.1）

| 权限 | 服务端域 | 前端域 | 能力 |
| --- | --- | --- | --- |
| `tools` | `host.tools` | — | 注册模型可调用工具，工具全名 `plugin__<id>__<name>` |
| `prompt` | `host.prompt` | — | 添加系统提示词槽位 |
| `http` | `host.http` | — | `/api/plugins/<id>/hooks` hooks、参数路由、（配合 `pipeline`）全局中间件 |
| `storage` | `host.storage` | — | 插件私有 KV（存 `<dataDir>/plugin-data/<id>/store.json`，删除插件代码保留） |
| `events` | `host.events` | `host.events` | 订阅宿主事件、发布插件私有事件到客户端、跨插件自定义 topic 总线 |
| `pipeline` | `host.pipeline`（及 `http.middleware`） | — | 全流程钩子：模型/上下文/提示词/工具/回合/压缩/转录/WS 出站广播 |
| `features` | `host.builtins` | — | 内置工具包装/替换/禁用、引擎会话插件组 Profile 热补丁 |
| `services` | `host.services` | — | 跨插件命名服务总线（插件叠插件）。拥有 `features` 权限也会获得该域 |
| `fs:plugins` | `host.pluginStudio` | — | 在线改写其他插件文件并触发热重载 |
| `ui:slots` | — | `host.slots` | 挂载 UI 插槽（`global.overlay` / `modal.overlay` 也可通过 `slots.mount` 挂） |
| `ui:commands` | — | `host.commands` | 注册斜杠命令、`@` 提及提供器与跨插件命令总线 |
| `ui:notify` | — | `host.ui` | 发送 toast、注入 `<style>`、挂载任意 DOM overlay |
| `ui:pipeline` | — | `host.pipeline` | 前端 `prompt:submit` 与 `ws:inbound` 拦截 |
| `sessions` / `models` | `host.sessions` / `host.models` | — | 正式会话驱动 API / 模型网关直接调用（含 `completeJson`） |
| `jobs` / `secrets` | `host.jobs` / `host.secrets` | — | SQLite 持久定时与后台任务 / AES-GCM 密钥与凭证代理 |
| `blobs` / `data` | `host.blobs` / `host.data` | — | 内容寻址大文件存储 / SQLite 文档集合、查询与迁移 |
| `policy` / `telemetry` | `host.policy` / `host.telemetry` | — | 策略审批审计与脱敏 / 指标、健康检查与诊断导出 |
| `i18n` | `host.i18n`（内置可用） | —（`host.i18n` 前端无需权限） | 允许 `contributes.locales[].host=true` 向宿主界面贡献/覆盖语言文案（见 §14） |

---

## 3. 生命周期、时序与返回值约定（必读避坑）

1. **激活签名**：`export default { async activate(host) {} }` 或 `export default async function activate(host) {}`（也兼容命名导出 `plugin`）。
   - `activate` 必须在 **15 秒内**完成，否则判定超时、回滚所有已登记副作用。
   - 所有注册函数（`register` / `addSlot` / `on` / `handle` / `route` / `wrap` / `provide` / `mount`）都返回一个**幂等 `DisposeFn`**。可以不手动调用（`host.effect(fn)` 会自动在停用时回收），也可在逻辑条件变化时提前调用。
2. **epoch 隔离**：每次启用/重载 `epoch` 递增；前端与服务端只分发当前 `epoch` 的事件。插件在异步回调中可检查 `host.signal.aborted` 或 `host.epoch` 判断自己是否已过期。
3. **返回值约定（`PipelineHandler`）**：
   - 对 `host.pipeline.on`（waterfall）：**返回新对象/新值则替换当前值；返回 `undefined` 则保留当前值继续传给下一个插件**。
   - 对 `host.pipeline.bail`：**返回 `undefined` 表示放行并交给下一个插件；返回非 `undefined` 对象则立即短路**。
   - 对 `host.pipeline.around`：签名 `(value, next, ctx)`，调用 `await next(value)` 或 `await next(newValue)` 进入下一层；不调用 `next` 即拦截。`next` 最多调用一次。
4. **错误隔离**：管线钩子默认捕获异常、打印警告并放行原值，不会拖垮主循环；如需异常即阻断，传第三个参数 `{ failClosed: true }`。默认单钩子超时 15s（可用 `{ timeoutMs }` 调整）。
5. **同名排序**：按 `priority`（默认 100）**从小到大**依次执行；同 priority 时被依赖插件（depth 小）先执行。`around` 洋葱中 **priority 大者包在最外层**。

---

## 4. 全流程管线点位速查（权限 `pipeline`）

`host.pipeline.on(point, handler, opts)` / `.bail(point, handler, opts)` / `.around(point, handler, opts)`。推荐直接写规范点位名，短别名同样可用：

| 点位（规范名 / 短别名） | 类型 | 输入值（必须保留字段） | 典型用途 |
| --- | --- | --- | --- |
| `prompt:compose` / `prompt` | waterfall | `{ sessionId, systemPrompt }` | 改写/追加系统提示词 |
| `context:messages` / `context` | waterfall | `{ sessionId, messages }` | 过滤/插入模型上下文消息 |
| `turn:input` / `input` | waterfall | `{ sessionId, text }` | 改写用户提示词文本（落盘前） |
| `model:request` / `model.request` | waterfall | `{ sessionId, model, systemPrompt, messages, tools, thinkingLevel }` | 换模型、裁剪工具 schema、注入上下文 |
| `model:response` / `model.response` | waterfall | `{ sessionId, message }` | 改写 assistant 回复文本/块（在落盘前） |
| `tool:before_exec` | bail | `{ sessionId, toolName, args }` → 返回 `{ allow: false, reason }` 拒绝 | 自定义拦截危险调用 |
| `tool:after_exec` / `tool.after` | waterfall | `{ sessionId, toolName, callId, args, result }`（`result: { content, isError?, details? }`） | 改写工具输出/脱敏/加标签（含 `codemode` 内层调用） |
| `submit:before` | bail | `{ sessionId, content, mode }` → 返回 `{ reject: true, reason }` | 在消息进入会话队列前直接拒绝（不会请求模型） |
| `turn:before_prompt` | bail | `{ sessionId, text }` → 返回 `{ blocked: true, reason }` | 用户消息落盘后、模型请求前拦截（生成错误提示气泡） |
| `turn:before_step` | bail | `{ sessionId, step }` → 返回 `{ stop: true, reason }` | 达到某条件提前结束循环步 |
| `compaction:before_exec` | bail | `{ sessionId, trigger }` → 返回 `{ cancel: true }` | 取消某次压缩（trigger: `manual`/`auto`/`model`/`overflow`） |
| `compaction:before` / `compaction.before` | waterfall | `{ sessionId, trigger, summary, keptMessages }` | 修改压缩摘要或保留消息 |
| `transcript:append` / `transcript.append` | waterfall | `{ sessionId, message }`（`message` 置为 `null` 则该条不写转录） | 持久化脱敏/拦截写入 |
| `ws:publish` | waterfall（**同步执行**） | `ServerEvent`；返回 `null` 丢弃该广播 | 拦截/改写发往 WebSocket 的事件（仅同步函数返回生效，async 返回值会被忽略） |
| `event:session:submit` / `event:session:compacted` / `event:turn:started` / `event:turn:ended` / `event:session:steer_drained` | 事件 | 对应负载 | 只读观测（异步派发，不阻塞主循环） |

自定义命名点位：`host.pipeline.on("my-custom", fn)` 配合 `await host.pipeline.emit("my-custom", value)` 可在插件间自建管线。

> 注意：已知保留点位名 `http:before` 当前请通过 `host.http.middleware(...)` 实现（常驻分发器、可热插拔），不要依赖未桥接的占位名。

---

## 5. 系统内置功能热插拔（权限 `features`）

```ts
host.builtins.list(): Array<{ name, description, readOnly, namespace?, origin }>
host.builtins.wrap(toolName /* "bash" 或 "*" */, middleware, opts?): DisposeFn
host.builtins.overrideTool(toolName, pluginToolDef): DisposeFn
host.builtins.disable(toolNames): DisposeFn
host.builtins.patchProfile({ disable?, insert?, replace? }): DisposeFn
host.builtins.mountSessionPlugin(def): DisposeFn
```

- `wrap(toolName, (call, next) => ..., { priority })`：
  - `call` = `{ sessionId, callId, name, args, signal }`；`call.args` 可修改，或 `await next(newArgs)` 显式传新参数。
  - 中间件返回结果格式与工具一致（`{ content: [{ type: "text", text }], isError? }` 或字符串）。
  - 多个插件同时 `wrap` 同一个工具时按 `priority` 形成多层洋葱，互不覆盖。
- `overrideTool(toolName, def)`：完整替换内置工具定义（如把 `bash` 替换为受控执行器）；插件停用时自动恢复原有工具实现。
- `disable(names)`：引用计数式禁用，在工具解析 schema、脚本工具集、执行入口三处同时生效。
- `patchProfile({ disable: ["plugin-shell-tool"], insert: [{ id, requires, apply(ctx) {...} }], replace: { "<builtin-plugin-id>": def } })`：作用于主对话、子代理、自动模式的新会话（并热挂载到已连接的活跃会话子作用域）。
  - 内置会话插件 id 示例：`plugin-shell-tool`、`plugin-fs-tools`、`plugin-fetch-tool`、`plugin-todo-tool`、`plugin-skill-tool`、`plugin-memory-tool`、`plugin-schedule-tool`、`plugin-tool-search`、`plugin-codemode`、`plugin-lsp-tools`、`plugin-checkpoint`、`host-mcp-tools`、`host-acp-tools`。

---

## 6. 插件叠插件（`services`、`tools`、`events`）

1. **服务装饰总线（权限 `services` 或 `features`）**：
   ```js
   // 插件 A
   host.services.provide("formatter", { format: (s) => s.trim() });
   // 插件 B（后启用，包装 A 的服务；对已获取的引用也立即生效）
   host.services.wrap("formatter", (orig) => ({ ...orig, format: (s) => "[" + orig.format(s) + "]" }));
   // 插件 C
   const out = await host.services.call("formatter", "format", " hi ");
   ```
   - `provide` 若同名已被占用会抛错；provider 停用后服务与其全部 `wrap` 装饰自动注销。
2. **覆盖其他插件的工具**：`host.builtins.overrideTool("plugin__other-id__tool_name", def)`（拥有 `features` 权限）可替换其他插件注册的工具，卸载自动恢复。
3. **跨插件命令调用（前端 `ui:commands`）**：`host.commands.register("do-it", fn)` 注册为 `<pluginId>:do-it`；`await host.commands.invoke("<pluginId>:do-it", args)` 调用。
4. **自定义事件 topic（服务端 `events`）**：`host.events.publish("my-topic", payload)` / `host.events.subscribe("my-topic", cb)` 用于同一服务端内插件间事件通信；`host.events.emit(type, payload)` / 客户端 `host.events.on(type, cb)` 用于本插件服务端 → 前端通信（前端按 `pluginId + epoch` 过滤）。

---

## 7. 工具、HTTP、存储与事件的精确签名

### 工具（`host.tools`，权限 `tools`）
```js
host.tools.register({
  name: "short_name",              // 必须在 contributes.tools 声明；默认 exposure 取声明值（缺省 deferred）
  description: "覆盖描述（可选）",
  parameters: { type: "object", properties: {...}, required: [...] },
  readOnly: false,
  async execute(args, execCtx) {   // execCtx: { signal, sessionId?, callId? }
    return "text result";          // 或 { content: [{ type: "text", text }], isError: false }
  },
});
```
- 全名自动加前缀：`plugin__<id>__<short_name>`。
- `deferred` 工具默认不直接内联进模型上下文，可由 `tool_search` 提升；设置 `contributes.tools[].exposure: "direct"` 可默认直接可见。
- `signal` 在插件停用或会话中止时 abort，长任务必须监听并尽快退出。

### HTTP（`host.http`，权限 `http`）
- `host.http.handle(method, path, handler)`：挂在 `/api/plugins/<id>/hooks<path>`。`path` 精确匹配（如 `/status`）。
- `host.http.route(method, pattern, handler)`：支持 `:param` 与结尾 `*`（如 `/users/:id`、`/files/*`），`req.params` 读取参数；同样挂在 `/api/plugins/<id>/hooks` 下。
- `handler(req)` 返回 `{ status?: number, body?: unknown, headers?: Record<string,string> }`（也可只返回 body 对象：`{ body: {...} }` 为推荐写法；若返回 `{ pong: true }` 会被视为整个响应对象，因此请用 `{ body: { pong: true } }`）。
- `req` 字段：`method, path, params, query, body, headers`（headers 白名单含 `content-type/accept/user-agent/x-request-id/x-api-key/authorization/x-plugin-raw`），以及 Platform 2.0 新增的 `rawBody?: Uint8Array`（非 JSON 请求体原始字节，≤50MB）与 `signal: AbortSignal`。
- 安全限制：普通 JSON 请求默认 30s 超时；响应 JSON 上限 10MB；禁止设置 `set-cookie` / `content-security-policy` / `x-frame-options`；写接口需同源。**二进制与 SSE 流式响应**（`return { body: Buffer.from(...) }` 或 `{ sse: async (writer) => { writer.send(data, event) } }`）见 §13.7。
- `host.http.middleware(fn, { pathPrefix })`（需 `http` + `pipeline` 或 `features`）：`fn(req, res, next)` 是 Express 风格中间件（`pathPrefix` 匹配 `req.originalUrl` 开头，如 `/api/chat`）。要么直接响应，要么调用一次 `next()`；插件停用时自动摘除。
- `host.http.fetch(path, { method?, query?, body? })`：插件内便捷调用本插件已注册的 HTTP hooks（不绕网络栈）。

### 提示词槽位（`host.prompt`，权限 `prompt`）
```js
host.prompt.addSlot("extra-rules", (ctx) => `会话 ${ctx.sessionId} 的额外规则`, { priority: 80 });
```
`render(ctx)` 同步返回字符串（`undefined` 表示本次不输出），由每会话 `PromptComposer` 按 priority 组装。

### 存储（`host.storage`，权限 `storage`）
`await host.storage.get(key)` / `set(key, value)` / `delete(key)`。value 需可 JSON 序列化。插件停用后调用会抛错。

### 事件（`host.events`，权限 `events`）
- 服务端 `host.events.on(source, cb)`：`source` 可为 `"chat:turn_end"`、`"interaction:changed"`、`"schedules:changed"`、`"all"`、`"channel"` 或 `"channel:type"`（如 `"chat:turn_start"`、`"subagent"`、`"links"`、`"auto"`）。
- `host.events.emit(type, payload)`：推送给本插件的前端（`type` 长度 ≤80 字符且不能叫 `"lifecycle"`，`payload` 必须 JSON 可序列化）。
- 跨插件即时消息：`host.events.publish(topic, payload)` / `host.events.subscribe(topic, cb)`；持久可靠投递见 `host.events.durable`（§13.4）。

---

## 8. 前端开发（`client.mjs`）

### UI 插槽（`host.slots.mount`，权限 `ui:slots`）
```js
host.slots.mount({
  slot: "topbar.primary",
  id: "widget-1",
  align: "end",      // start | center | end
  order: 50,         // 小者在前
  mount(el) {
    // 纯 DOM 操作；可以挂 document.body 做浮层，但记得在 cleanup 中移除
    el.innerHTML = `<button class="btn small">打开</button>`;
    return () => { /* 清理所有 DOM 与事件监听 */ };
  },
});
```
开放的 16 个 `slot`：
`topbar.primary`、`topbar.menu`、`bottombar`、`composer.actions`、`rightpanel.tabs`、`file.preview.toolbar`、`message.actions`、`leftpanel.sections`、`contextmenu.file`、`contextmenu.message`、`chat.empty`、`sidebar.header`、`sidebar.footer`、`modal.overlay`、`global.overlay`、`settings.panel`。

- 若挂载 `global.overlay` 或 `modal.overlay`，`host.slots.mount` 会自动为你创建独立全屏浮层容器（不需要放 React 树位置），`mount(el)` 返回 cleanup 即可。
- 更简单的方式：拥有 `ui:notify` 权限直接调用 `host.ui.overlay((el) => { ... return cleanup; })`，无需在 `contributes.slots` 声明。

### 命令与提及（权限 `ui:commands`）
- `registerSlash({ name, description, hint?, run({ args }) { return "提示文本"; } })`：`name` 须在 `contributes.commands` 声明；**拒绝覆盖内置斜杠命令**。返回字符串会用 toast 展示；若返回字符串且想直接发送给模型，可在返回文本中自行处理或用 `ui.notify`。
- `registerMention({ id, label?, search(query) { return [{ id, title, subtitle?, text? }]; } })`：提供 `@` 提及候选。
- `register(name, fn)` / `invoke(name, args?)` / `list()`：跨插件命令总线。

### 前端管线（权限 `ui:pipeline`）
- `host.pipeline.on("prompt:submit", (v) => ...)`：`v = { text, conversationId, delivery }`。改写返回 `{ ...v, text: "新文本" }`；返回 `{ ...v, text: "" }` 阻断本次发送。
- `host.pipeline.on("ws:inbound", (event) => ...)`：同步变换 WS 入站 `ServerEvent`，返回 `null` 可拦截该事件不交给 App。

---

## 9. 安装、热重载、在线源码热改与热补丁

### 路径纪律（最容易踩坑的一点）
- 本地目录「安装」是把源目录**复制**到 `<pluginsDir>/<id>/`（安装版默认 `~/.moor/plugins/<id>/`）。改完源目录后，仅点「重载」不会同步源目录改动，需要重新安装或覆盖运行副本。
- **推荐热改方式**：直接改 `<pluginsDir>/<id>/` 里的运行文件，或用在线热改接口。
- 默认已启用插件开启 `fs.watch`：直接修改 `<pluginsDir>/<id>/server.mjs` / `client.mjs` / `manifest.json`，约 300ms 后自动热重载（若通过 API `writePluginFiles` 写入，会自行完成重载与回滚保护）。

### HTTP 管理接口（同源，JSON）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/plugins/docs/guide` | **获取完整插件开发手册**（安装版二进制内嵌，任何环境可读） |
| GET | `/api/plugins` | 列表（含 `enabled/status/epoch/tools/dependents/cascadeDisabled`） |
| POST | `/api/plugins/install` | 在线包 `{ url: "https://..." }` / `{ source: "..." }` 或本地目录 `{ sourcePath: "...", enable?: boolean }`；覆盖升级权限扩大时返回 `409 PERMISSION_ESCALATION`，确认后传 `allowPermissionChange: true` |
| GET | `/api/plugins/runtime/health` / `/api/plugins/:id/health` | 全局启用插件健康状态 / 单插件自定义健康检查与运行指标 |
| GET | `/api/plugins/runtime/diagnostics` | 下载脱敏诊断包 JSON（插件清单、指标、任务、审计摘要） |
| GET / POST | `/api/plugins/approvals/pending` / `/api/plugins/approvals/:id/resolve` | 查询待处理的策略审批 / 提交 `{ approved: true\|false }` 审批决定 |
| GET | `/api/plugins/audit` | 查询审计日志（`?pluginId=&limit=`，数据已脱敏） |
| GET / POST | `/api/plugins/:id/jobs...` / `/api/plugins/jobs/all` | 持久任务列表、触发、暂停/恢复/取消与运行历史（详见 §13.1） |
| POST | `/api/plugins/:id/enable` | 启用（自动拓扑启用缺失的强依赖并恢复级联停用项） |
| POST | `/api/plugins/:id/disable` | 停用（级联停用强依赖它的下游） |
| POST | `/api/plugins/:id/reload` | 热重载（递增 `epoch`） |
| PUT | `/api/plugins/:id/files` | `{ files: { "server.mjs": "...", "manifest.json": "..." } }` 在线写入并热重载，失败自动回滚备份并恢复旧实例 |
| GET | `/api/plugins/:id/files` | 读取插件内所有可编辑文本文件（`.mjs/.js/.json/.css/.md/.txt`，跳过 `node_modules`/`.bak`） |
| POST | `/api/plugins/:id/hot-patch` | `{ patches: [{ point, code, kind?: "waterfall"\|"bail"\|"around", priority? }] }` 注入内存热补丁（`code` 为函数体，参数 `value, next, ctx`） |
| DELETE | `/api/plugins/:id/hot-patch` | 清除该插件所有在线热补丁 |
| GET | `/api/plugins/runtime/introspect` | 查看当前挂载的管线点位及钩子数、服务名、中间件数、能力契约、任务与插件运行指标（`telemetry`） |
| POST | `/api/plugins/:id/data/clear` | 清除插件持久化 KV（需先停用） |
| DELETE | `/api/plugins/:id` | 删除代码并卸载（保留 `plugin-data/<id>`） |

### `manage_plugin` 模型工具
支持 `action`：`install | enable | disable | reload | remove | list | write_code | hot_patch | clear_hot_patches | introspect | docs | package`。
- `install` 支持 `sourcePath`（目录 / `.zip` / `.tar.gz` / 在线 URL）或 `url`（在线包或 GitHub 链接），通过 URL/压缩包安装时默认启用（`enable:false` 关闭）。
- `docs`：直接返回本手册全文（适用于安装版用户在线自查，无需仓库文件）。
- `package`：把已安装插件或指定目录打成根目录含 `manifest.json` 的标准 `.zip`（传 `id` 和可选 `sourcePath`/`outputDir`）。
- `write_code` 示例：`manage_plugin({ action: "write_code", id: "my-plugin", files: { "server.mjs": "export default {...}" } })`
- `hot_patch` 示例：`manage_plugin({ action: "hot_patch", id: "my-plugin", patches: [{ point: "model:request", code: "return { ...value, systemPrompt: value.systemPrompt + '\\n[标记]' };" }] })`
- `hot_patch` 的 `code` 是 async 函数体，参数为 `(value, next, ctx)`，可以直接使用 `await`。

---

## 10. 常见反模式与排错清单

- **工具没出现在模型上下文**：检查 `contributes.tools` 是否声明了该短名、`exposure` 是否默认 `deferred`、插件是否 `active`（查看 `error` 字段）、是否被 `host.builtins.disable` 禁用。
- **`host.pipeline` 是 `undefined`**：`manifest.permissions` 漏加 `"pipeline"`。同理 `host.builtins` 需要 `"features"`、`host.services` 需要 `"services"` 或 `"features"`。
- **`ws:publish` 拦截没生效**：点位是同步求值，处理器不要写 `async`（返回 Promise 会被忽略），直接同步返回 `event` 或 `null`。
- **前端 DOM 没清理**：`mount(el)` 务必返回 cleanup 移除动态创建的节点、定时器与事件监听，或统一 `host.effect` 登记。前端按 `epoch` 隔离，若旧 DOM 残留说明 cleanup 未释放它。
- **工具执行超时或中止无响应**：`execute` 内耗时循环/子进程要监听 `execCtx.signal` 的 `abort`。
- **改了仓库 `examples/plugins/` 却不生效**：改的是源目录而非运行副本，运行位置是 `<dataDir>/plugins/<id>/`。

## 11. 自测建议
1. 纯函数/业务逻辑写进插件模块单测；可直接用 `@app/plugin-sdk/mock` 的 `createMockPluginHost()` 在离线环境捕获 `host` 注册的 tools / HTTP hooks / pipeline / services，通过 `callTool` / `callHttp` / `pipeline.emit` 模拟调用，`await dispose()` 验证副作用回收；
2. 用 `PluginManager`（`dataDir: mkdtemp`）做单插件激活/停用/依赖级联/热改回滚测试；
3. 用 `createTestEnv`（`apps/server/testkit/harness.ts`，假模型网关）测真实模型回合；
4. 用 `scripts/e2e-kit` 写真 Chrome E2E（参考 `scripts/omni-plugins-e2e.ts`）。

---

## 12. 插件文档同步纪律（强制）

> **插件一旦发生任何变动，必须同步更新它的文档。**

适用范围：代码逻辑、manifest 权限、`nodeModules`、`contributes`（tools / commands / slots / services / dynamicTools）、HTTP hooks 路径与请求/响应结构、存储键与数据 Schema、UI 交互、依赖关系或使用方式的变化。

- **必做**：
  1. 同一轮修改中更新插件目录内的 `README.md`（或专门的 `API.md` / `guide.md`），写明新接口、新配置、权限变化与版本号。
  2. 公开契约变化时递增 `manifest.json` 的 `version`。
  3. 在线热改时把更新后的 `README.md` **和代码一起**放进 `manage_plugin({ action: "write_code", files: { "server.mjs": ..., "README.md": ... } })` 或 `PUT /api/plugins/:id/files` 的 `files` 里——否则改动的代码和旧文档会一起被打包分发。
  4. 若插件修改了提供给其他插件的能力或 `host.services` 接口，同步更新 `contributes.services` / `contributes.capabilities` 声明与依赖方文档。
  5. 仓库内官方插件（如 `plugins/qq/`、`plugins/policy-guardian/`、`plugins/plugin-observatory/`）改动时，同步 `docs/project-outline.md`；平台契约变化时同步本手册 `docs/plugin-development.md`。

---

## 13. Omni Platform 2.0：平台原语、供应链信任与流式能力

在 1.0 内核之上，Omni 2.0 把「驱动会话、直接调模型、后台长任务、密钥代理、大文件存储、文档数据库、动态工具、能力契约、可靠事件、策略审批审计与运行观测」收进宿主核心提供。所有域依然**按 `manifest.permissions` 挂载**，停用插件时自动回收。

### 13.1 新增权限速查（权限总数 21 项）

| 权限 | `host` 域（服务端） | 主要方法 |
| --- | --- | --- |
| `sessions` | `host.sessions` | `create({title?, workspaceId?, model?, permission?, extraSystemPrompt?})` → `{id, title, workspaceId}`；`get(id)` / `list({workspaceId?, limit?})`；`submit(id, text, {model?, delivery?: "steer"\|"queue", timeoutMs?, wait?, signal?})`（默认 `wait:true` 同步等终态返回 `{conversationId, finalText, error?, durationMs?}`；`wait:false` 立即返回 `{accepted:true}`）；`steer(id, text)` / `cancel(id)` / `wait(id, {timeoutMs?, signal?})` / `history(id, limit)` / `delete(id)` |
| `models` | `host.models` | `list()`；`complete({prompt? \| messages?, system?, model?, thinkingLevel?, jsonSchema?, timeoutMs?, signal?})` → `{text, json?, model, usage?, stopReason}`；`completeJson({..., schema})` → 解析后的 JSON 对象（自动剥 markdown fence 并提取首个 JSON 对象）；`stream(opts, onDelta)` |
| `jobs` | `host.jobs` | `schedule(def, handler)` → `DisposeFn`；`trigger(name, payload?)`；`cancel(name)`；`pause(name)` / `resume(name)`；`list()`；`history(name?, limit?)` |
| `secrets` | `host.secrets` | `set(key, value)`（string 或 JSON 对象，AES-256-GCM 加密存 SQLite）/ `get(key)` / `delete(key)` / `list()`；`handle(key)` → `{ref}` / `resolve(ref)`（仅限本插件命名空间）；`request({secretKey, url, method?, headers?, body?, allowedHosts?, allowMethods?, timeoutMs?})` 凭证代理 |
| `blobs` | `host.blobs` | `put(bytesOrString, {filename?, mimeType?})` → `{id, size, sha256}`；`get(id)` → `Uint8Array`；`stat(id)`；`list()`；`delete(id)`（存 `<dataDir>/plugin-data/<id>/blobs/`，单文件上限 50MB） |
| `data` | `host.data` | `put(collection, doc)`（无 id 自动生成）/ `get(collection, id)` / `delete(collection, id)` / `query(collection, {where, orderBy, order, limit, offset})` / `count(collection, where)` / `clear(collection)` / `export()` / `import(data)` / `migrate(toVersion, (fromVersion) => {...})` |
| `policy` | `host.policy` | `addRule(rule)`（`{id?, effect: "allow"\|"deny"\|"ask", tools?: string[], plugins?: string[], argsMatch?: Record<string, unknown>, reason?, priority?}`）/ `removeRule(id)` / `removeRules()` / `listRules()`；`check({toolName, args, sessionId?})`；`autoEnforce()`（**同时需 `pipeline` 权限**：自动挂接 `tool:before_exec` 拦截与 `tool:after_exec` 审计）；`requestApproval({title, detail?, timeoutMs?})`；`audit({kind, summary, data?})` / `queryAudit(limit?)`；`redact(text)` |
| `telemetry` | `host.telemetry` | `inc(name, value?, labels?)` / `gauge(name, value, labels?)` / `observe(name, ms, labels?)`；`snapshot()`；`health(name, () => boolean\|Promise<boolean>)` |

#### `jobs.schedule` 细节
- `def` 字段：`{ name, cron?, timezone?, intervalMs?, delayMs?, enabled?, overlap?: "skip"|"queue"|"parallel", timeoutMs?: number, retry?: { maxAttempts?, backoffMs?, factor? }, payload? }`（`cron` / `intervalMs` / `delayMs` 至少给一个）。
- `handler(ctx)` 收到 `{ jobName, runId, attempt, payload, signal }`。超时与插件停用/重载会触发 `signal.abort`——耗时任务务必监听 `signal` 并及时退出。
- 持久化：定义存 `omni_jobs`，运行历史存 `omni_job_runs`（每任务保留最近 500 条），进程重启时上次未完成的 `running` 记录自动标为 `interrupted` 错误，不会永久悬挂。
- 管理 API：`GET /api/plugins/:id/jobs`、`POST /api/plugins/:id/jobs/:name/trigger|pause|resume|cancel`、`GET /api/plugins/:id/jobs/:name/history`、`GET /api/plugins/jobs/all`（跨插件总览）。

#### `secrets.request` 凭证代理细节
- 字符串密钥默认以 `Authorization: Bearer <secret>` 注入（密钥名含 `basic` 时用 Basic，含 `header:<HeaderName>` 时注入自定义 Header）。
- 对象型密钥若含 `{ access_token, refresh_token, token_url, expires_at }` 会在临近过期时自动刷新并回写加密存储。
- 建议传入 `allowedHosts: ["api.github.com"]` 与 `allowMethods: ["GET", "POST"]` 做域名与方法白名单约束。
- 审计日志只记录目标 host、method 和 status，绝不记录 Token 明文。主密钥文件在 `<dataDir>/plugin-secrets.key`（0600），与 `app.db` 分离存放。
- 治理说明：凭证代理降低误泄露与配置分散风险；由于插件仍是同进程 JS，它不是抵抗恶意插件读取内存的进程隔离沙箱。

### 13.2 动态工具注册（`tools` 权限增强）

- `host.tools.registerDynamic({ name, description, parameters, readOnly?, capabilities?, exposure?: "direct" | "deferred", execute })`：
  - 若 `name` 已在 `contributes.tools` 声明则按普通工具注册；
  - 否则需 manifest 声明 `contributes.dynamicTools: true`，否则抛错提示。自动带 `plugin__<id>__<name>` 命名空间，默认 `deferred` 按需暴露（推荐，避免一次挂载上百个工具挤爆上下文）。
- `host.tools.list()`：列出当前会话桥可见的全部工具名（内置 + 插件 + 动态工具）。

### 13.3 服务总线 2.0 与能力契约（`services` 权限增强）

- **延迟装饰器**：`host.services.wrap("name", orig => newObj)` 现在允许在服务 `provide` 之前注册；提供者一旦上线装饰自动生效，装饰器停用自动摘除。
- **替换与恢复**：`host.services.provide(name, impl, { replace: true })` 可覆盖同名服务，停用覆盖者后原服务自动恢复。
- **可用性通知**：`host.services.onChange(name, cb)` 订阅服务上线/下线/装饰变化（自动随插件停用注销）。
- **能力契约与版本协商**（`host.services.capabilities`，按能力名路由而不写死插件 ID）：
  ```js
  // 提供者
  host.services.capabilities.provide({
    capability: "vector-store",
    version: "1.2.0",
    priority: 20, // 小者优先
    health: async () => true, // 可选健康检查；不健康实例自动跳过
    schema: {
      search: {
        params: { type: "array", items: { type: "string" } }, // 参数元组 JSON Schema
        result: { type: "array" },
      },
    },
    impl: { search: async (query) => [] },
  });
  // 调用方
  const res = await host.services.capabilities.invoke("vector-store", "search", "hello");
  host.services.capabilities.list("vector-store"); // [{capability, version, ownerPluginId, priority}]
  ```
  - 支持 JSON Schema 子集校验（type/required/properties/items/enum/minimum/maximum/pattern）、30s 调用超时、多实现按 priority 与健康度自动回退。调用与 `services.call` 均自动计入宿主 `telemetry` 指标。

### 13.4 可靠事件 Outbox（`events` 权限）

`host.events.durable`（底层为 SQLite `omni_outbox` 日志表，与即时内存 `publish/subscribe` 并存）：
- `await host.events.durable.publish(topic, payload, { idempotencyKey })` → 返回事件 id；`idempotencyKey` 相同不会重复落盘。先落盘再投递。
- `host.events.durable.subscribe(topic, async (ev) => { /* ev: {id, topic, payload, offset} */ }, { retryMs?: 500, maxAttempts?: 5 })`：
  - 每个订阅者游标持久化在 `omni_outbox_offsets`（键为 `pluginId + topic`），插件热重载/停用后重新订阅会从上次已确认的 offset 继续消费积压（同一插件在同一 topic 下串行消费保证顺序）；
  - 抛错按指数退避重试；达到 `maxAttempts` 仍失败则写入死信 `omni_outbox_dead` 并推进游标，避免卡死整个队列。
- `replay(fromOffset, { topic?, limit? })`：从指定位置重放事件给当前订阅者（不改动持久游标）。
- `deadLetters()`：查看本插件的死信记录。

### 13.5 策略、审批与审计中心

- 参数匹配 `argsMatch`：点路径（如 `"command"`、`"file.path"`）匹配字符串包含、`*` glob 或 `/regex/flags`；工具名 `tools` 与插件短名 `plugins` 支持 `*` 通配；`priority` 小者先匹配。
- `autoEnforce()` 挂载优先级为 20（在常规业务拦截之前生效），`failClosed: true` 保证策略钩子异常时不放行。
- 前端审批入口：「设置 → 插件」顶部自动显示待审批卡片（批准/拒绝）；也可通过 HTTP 轮询：
  - `GET /api/plugins/approvals/pending`
  - `POST /api/plugins/approvals/:approvalId/resolve` body `{ "approved": true }`
  - `GET /api/plugins/audit?pluginId=<id>&limit=200` 查看审计日志（宿主已对密码/Token 字段脱敏）。
- 参考官方插件源码：`plugins/policy-guardian/`（完整服务端 + 前端设置面板）。

### 13.6 观测、健康与诊断导出

宿主核心自动采集每个插件的以下指标（无需插件写代码）：
- 每个管线点位的钩子执行次数、失败次数、超时次数、平均/最大耗时、最近错误与发生时间；
- 每个 HTTP hooks 路径的请求耗时与成功/失败；
- `host.services.call` 与 `capabilities.invoke` 的调用指标、插件重载次数、插件自定义 `host.telemetry` 指标与 `health` 检查。

HTTP 接口：
- `GET /api/plugins/runtime/introspect`：现在返回 `{ points, services, capabilities, middlewareCount, jobs, telemetry }`。
- `GET /api/plugins/runtime/health`：启用插件健康状态与待审批列表。
- `GET /api/plugins/:id/health`：单插件自定义健康检查结果与运行指标。
- `GET /api/plugins/runtime/diagnostics`：下载**已脱敏**的完整诊断包 JSON（含插件清单、钩子统计、指标、审计摘要），可直接发给开发者。

参考官方插件源码：`plugins/plugin-observatory/`（设置页内展示全局运行时指标、能力契约与任务状态，一键下载诊断包）。

### 13.7 二进制与 SSE 流式 HTTP（`http` 权限）

- **二进制上传**：非 `application/json` 请求体（或请求头 `x-plugin-raw: 1`）在 `req.rawBody`（`Uint8Array`）中提供原始字节，上限 **50MB**，绕开全局 4MB JSON 解析器。
- **二进制/文本下载**：`return { body: Buffer.from(...), headers: { "Content-Type": "application/pdf" } }` 或 `return { body: "plain text" }`——`Uint8Array`/`Buffer` 按二进制直写，`string` 按纯文本直写（不再 JSON 序列化加引号），对象仍走 JSON。
- **SSE 流式推送**：返回 `{ sse: async (writer) => { ... } }`：
  - `writer.send(data, eventName?)`：`data` 为字符串时原样写入 `data:` 行，其他类型自动 JSON 序列化；
  - `writer.comment("keepalive")`：发送 SSE 注释行保活；
  - `writer.closed`：客户端是否已断开；
  - 请求对象 `req.signal` 在客户端断开或超时时 abort。
  - SSE 默认不受 30s 限制；如需给长任务设置自定义超时，在返回的 response 对象中传 `timeoutMs: 毫秒`（0 表示不超时）。
- 插件内部自测 hooks 可直接用 `await host.http.fetch(path, { method, query, body })` 走本地路由（不绕网络栈），前端 `client.mjs` 在拥有 `http` 权限时也可直接用 `host.http.fetch(path, { method, body, timeoutMs, signal })`（内置 GET 请求去重、超时与统一错误处理）。
- 前端 `ui:notify` 权限新增组件工具包：`host.ui.modal({ title, body: HTMLElement | string, onClose? })`（返回 `DisposeFn`，按主题 token 渲染）与 `await host.ui.confirm({ title, message, confirmText?, danger? })`。

### 13.8 供应链信任、权限扩大审查与 Node 模块声明边界

`manifest.json` 新增可选字段：
- `nodeModules: string[]`：声明允许静态导入的**敏感** Node 内建模块，例如 `["node:fs", "node:fs/promises", "node:child_process"]`。在激活前，宿主静态扫描插件目录所有 `.mjs`/`.js` 的 `import ... from` / `export ... from` / `import("字面量")`：
  - 纯工具型内建模块（`path`、`url`、`crypto`、`os`、`util`、`assert`、`buffer`、`stream`、`events`、`string_decoder`、`zlib`）默认放行，无需声明；
  - 敏感模块（`fs`、`child_process`、`worker_threads`、`net`、`tls`、`process`、`vm`、`module` 等）若未在 `nodeModules` 声明，插件激活直接报 `Undeclared Node builtin module imports` 错误，提示精确模块与文件。
- `channel: "stable" | "beta"`、`contributes.capabilities: { provides?: string[], requires?: string[] }`、`signature: { algorithm: "ed25519", publicKey, value }`。
- **包签名 `PLUGIN_SIG.json`**：放在插件包根目录，格式为：
  ```json
  {
    "algorithm": "ed25519",
    "publicKey": "<SPKI DER 的 base64 或 PEM>",
    "signature": "<对 JSON.stringify(files) 的 Ed25519 签名 base64>",
    "files": { "manifest.json": "<sha256 hex>", "server.mjs": "<sha256 hex>" }
  }
  ```
  安装后宿主自动核验文件 SHA-256 与 Ed25519 签名，`PluginInfo.trust` 标记 `verified`（已验证，含 `signer` 指纹）/ `unsigned`（未签名）/ `unverified`（签名不符或文件被篡改）。设置 → 插件 概览中展示该信任状态。
- **权限扩大确认**：覆盖安装已有插件时，若 `permissions` 新增权限、或 `nodeModules` 新增模块、或新开启 `contributes.dynamicTools`，`POST /api/plugins/install` 返回 `409` 与 `{ code: "PERMISSION_ESCALATION", diff: [...] }`。前端设置面板会弹出确认框；API/工具调用方可传 `allowPermissionChange: true` 显式确认后重试。
- **边界诚实声明**：`permissions` 门面裁剪与 `nodeModules` 静态扫描是**声明式治理与供应链透明度机制**，用来拦截误用、权限漂移和未声明高风险操作；**它们不是进程级安全沙箱**，无法阻止蓄意混淆或动态 `import(variable)` 的同进程恶意代码。运行完全不可信的第三方代码仍需外部隔离环境（独立进程/容器/虚拟机）。




## 14. 本地化与语言包插件（`contributes.locales` + `host.i18n`）

Moor 内置只维护两套语言目录：`zh-CN`（简体中文，键真源）与 `en`（English）。**其它所有语言（繁体中文、日语、法语等）全部由语言包插件提供。**

### 14.1 语言解析与回退规则

- `settings.locale` 默认 `"system"`：前端遍历 `navigator.languages`，任一以 `zh` 开头 → `zh-CN`；否则 → `en`。系统解析**只在内置中英之间进行**，不会因为安装了日语包就自动切日语。
- 用户显式选择的语言若对应插件语言包被停用/删除：界面立即回退系统解析出的内置语言并提示，不改设置值；重新启用后自动恢复。
- 语言包词条按 ICU MessageFormat 格式化（支持 `{name}`、`{count, plural, ...}`、`{gender, select, ...}`、`<b>…</b>` 等标签、`Intl.NumberFormat/DateTimeFormat/ListFormat`）。

### 14.2 最小纯 JSON 语言包插件

语言包插件**可以完全只有 `manifest.json` 和 `locales/<locale>.json`**，无需 `server.mjs` 或 `client.mjs`（参考仓库 `plugins/moor-lang-ja/`）：

```text
moor-lang-ja/
  manifest.json
  locales/ja.json
```

`manifest.json`：
```json
{
  "id": "moor-lang-ja",
  "name": "Japanese Language Pack",
  "version": "1.0.0",
  "permissions": ["i18n"],
  "contributes": {
    "locales": [
      { "locale": "ja", "label": "日本語", "dir": "ltr", "priority": 0, "host": true }
    ]
  }
}
```

`locales/ja.json`（扁平字符串映射，标准 ICU 语法）：
```json
{
  "common.save": "保存",
  "common.cancel": "キャンセル",
  "chat.send": "送信",
  "plugin.moor-lang-ja.hello": "こんにちは！"
}
```

- **宿主界面词条**：`host: true` 的条目可直接使用内置消息键（如 `common.save`）。必须声明 `permissions: ["i18n"]`；未声明 `i18n` 权限的语言包只能写入自身命名空间键（`plugin.<id>.*` 或 `<id>.*`），其它键在合并时会被忽略。
- **纯插件自用文案**：`host` 省略或设为 `false`，键放在 `plugin.<id>.*` 命名空间下，通过 `host.i18n` 读取。
- **优先级合并**：同一 `locale` 多个语言包冲突时，`priority` 大者覆盖小者；同 priority 按启用顺序，再按 `pluginId` 字典序，结果确定性可复现。冲突列表会在接口与插件信息中统计，不阻断运行。
- **格式限制与安全**：扁平 JSON 字符串对象，单文件 ≤ 256KB，键 ≤200 字符、值 ≤20,000 字符；拒绝 `__proto__`/`prototype`/`constructor` 键与非法 ICU 语法；`plural` 必须含 `other` 分支。语言包文案按纯文本渲染，不执行 HTML/脚本。
- **获取内置完整键清单**：
  - HTTP：`GET /api/plugins/locales/builtin-keys`（返回 `{ locales, keys, zhCN, en }`）
  - 源码包：`@app/i18n` 的 `zhCN` / `en`（`packages/i18n/src/locales/`）
  - CLI 报告：`npm run i18n:report`（内置一致性校验）；`npx tsx scripts/i18n-report.mjs --pack <插件目录>`（检查某个语言包覆盖率与错误）
- **manifest 文本本地化**：`description`、`contributes.tools[].description`、`contributes.commands[].description`、`contributes.slots[].title` 支持写 `"$t:<key>"`（例如 `"description": "$t:desc"`），引用插件自身 `locales/<locale>.json` 里的键。客户端请求 `GET /api/plugins?locale=<locale>` 或插件界面显示时自动解析；普通字符串仍按原样兼容。

### 14.3 插件 API：`host.i18n`

**服务端 `server.mjs`（`host.i18n` 内置可用，不依赖额外权限）**：
- `host.i18n.resolve()`：返回当前界面语言（`settings.locale` 非 `system` 则返回它，否则按服务器环境解析到 `zh-CN` 或 `en`）。
- `host.i18n.localeFor(req?)`：按 `settings.locale` → 请求 `headers["accept-language"]`（中文→`zh-CN`，非中文→`en`）→ 环境变量 顺序解析目标语言。发往外部渠道（QQ、Webhook 等）的文字在发送时按此语言渲染并冻结，不随之后切语言改写。
- `host.i18n.t(key, params?, locale?)`：同步用内置目录翻译（外部渠道模板）。
- `await host.i18n.tAsync(key, params?, locale?)`：异步读取合并目录（**插件自身语言包优先** → 宿主合并语言包 → 内置目录），推荐插件自身文案使用。

**浏览器 `client.mjs`（`host.i18n` 所有插件可用，无需权限）**：
- `host.i18n.locale` / `host.i18n.dir`：当前生效语言与文本方向（`"ltr"` / `"rtl"`）。
- `host.i18n.t(key, params?)`：翻译插件自身 `locales/<locale>.json` 中的键（自动预取与缓存；找不到时回退 `en` 目录再回退键名）。同时若查宿主键也可通过接口/内置规则处理，插件自绘 UI 最推荐用 `plugin.<id>.*` 键。
- `host.i18n.onChange(cb)`：语言切换（或自身词条加载完成）时回调 `cb(locale)`，用于刷新插件用原生 DOM 自绘的 UI。**务必在 `onChange` 中重新调用 `t()` 更新 DOM 文本，不要缓存初次渲染的中文/英文字符串。**

示例（`client.mjs` 自绘按钮随语言热切换）：
```js
export default {
  activate(host) {
    host.slots?.mount({
      slot: "topbar.primary", id: "greet", title: "Greet",
      mount(el) {
        const btn = document.createElement("button");
        el.appendChild(btn);
        const render = () => { btn.textContent = host.i18n.t("plugin.my-plugin.greet"); };
        render();
        const off = host.i18n.onChange(render);
        return () => { off(); btn.remove(); };
      }
    });
  }
}
```
（纯客户端插件只想翻译自身字符串时，`onChange` 在 `locales` 中声明 locale 即可被加载；`host.i18n.t` 不要求 `i18n` 权限。）
