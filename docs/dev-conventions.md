# 开发公约：临时文件、脚本、测试数据与截图

> 这份文档回答一个具体问题：**开发/验证过程中产生的「临时东西」该放哪、什么时候删、哪些地方绝对不能放**。
> 和其他文档的分工：`design-philosophy.md` 管架构与不变量，`common-components.md` 管可复用零件，`project-outline.md` 管代码在哪，`design/` 管新功能方案；本文件只管开发过程的产物卫生。

## 项目地图同步规则（强制）

- `docs/project-outline.md` 是仓库结构地图。改动模块位置、目录职责、工具清单/名称、MCP 桥或核心调用链时，**必须同步更新该地图**，提交前自查。
- **发现不一致要当场改**：任何 Agent 发现地图或文档与代码不符（文件不存在、旧工具名、职责描述过时），先读源码核实，然后顺手修正文档再继续任务，不要把过时描述留在仓库里。


## 1. 一句话规则

**临时东西只允许出现在两个地方：系统临时目录（`os.tmpdir()`）或仓库根的 `.tmp/`（已 gitignore）。其余位置（仓库根、`apps/`、`packages/`、`docs/`、`design/`、`scripts/` 根、`.app/uploads/`、默认 `data/`）一律不放；用完即删，任务收尾必须确认已清理。**

## 2. 放置位置总表

| 产物 | 放哪里 | 是否进仓库 | 说明 |
| --- | --- | --- | --- |
| 单元/集成测试的临时数据、临时 SQLite 库、临时工作区 | `mkdtemp(join(tmpdir(), "app-<purpose>-"))` | 否 | 现有测试的统一做法（如 `app-lock-test-`、`app-migrate-test-`、`app-attachments-`）；在 `afterEach` / `finally` 里 `rm(dir, { recursive: true, force: true })` |
| 必须在系统临时目录之外创建的测试夹具（例：pi 导入扫描会跳过 `tmpdir` 下的 scratch 会话） | 仓库根 `.tmp/` 下 `mkdtemp(join(<repoRoot>, ".tmp", "app-<purpose>-"))` | 否（`.tmp/` 已忽略） | 先 `mkdir(<repoRoot>/.tmp, { recursive: true })` 再 `mkdtemp`；同样在 `afterEach` / `finally` 清理 |
| 正式的 E2E / 工具脚本（可重复运行、有 npm script 入口） | `scripts/<name>.ts` + `package.json` 的 `scripts` 条目 | 是 | 文件头写用途与运行方式（参考 `scripts/scroll-stability-e2e.ts`），内部自己创建并清理临时目录、使用随机空闲端口 |
| 一次性临时脚本 / 复现脚本 / 调试脚本 | `.tmp/scripts/` 或系统临时目录下的 `app-<purpose>-*` 目录 | 否 | 用完即删；不要留在仓库根、`scripts/`、`apps/`、`packages/` 里（`scripts/` 只放要长期保留的脚本） |
| 手工验证 / 浏览器端到端用的隔离数据目录 | `.tmp/<task-slug>/data`（或系统临时目录） | 否 | 启动服务时显式传 `--data-dir`（如 `.tmp/manual-xxx/data`）并使用独立端口；**绝不使用默认 `data/`**，也绝不写用户已打开的工作区 |
| 验证用临时截图 / 录屏 / 导出的中间文件 | `.tmp/screenshots/<date>-<topic>/` 或系统临时目录 | 否 | 验证结束即删；不要放在仓库根或 `design/` 里 |
| 设计文档确实需要留档的截图/示意图 | `design/assets/<YYYY-MM-DD-slug>/`，在对应 `design/*.md` 中引用 | 是（确有必要时） | 只保留真正要长期引用的少数几张，其余临时截图仍按上一行处理 |
| 运行日志、命令重定向输出 | 当前任务的临时目录内（`.tmp/logs/` 或该任务的 temp root） | 否 | 不收进仓库根；PowerShell 重定向用 `$null`，bash 用 `/dev/null`，不要写 `> nul`（Windows 会生成一个名为 `nul` 的残留文件） |
| 项目长期产物：`apps/web/dist`、`node_modules`、`coverage` 等 | 各自默认位置 | 否（已忽略/构建产物） | 不属于临时文件，不要手工挪位置 |
| 用户/运行时数据 | `data/`、工作区 `.app/uploads/` | `data/` 否；`.app/` 视工作区而定 | 测试和脚本**只读不写**；不得重置或清空；验证产生的对话/工作区/文件/定时任务/记忆要清掉 |

## 3. `.tmp/` 约定（仓库内暂存区）

- `.tmp/` 位于仓库根、整目录被 `.gitignore` 忽略，是**仓库本地草稿区**，不是持久目录：里面的任何东西随时可以删，不要在这里放需要保留的文件。
- 按任务分子目录，避免互相覆盖：`.tmp/scripts/`（一次性脚本）、`.tmp/screenshots/`（截图）、`.tmp/<task-slug>/`（验证数据目录/日志）。
- 命名带唯一前缀 `app-<purpose>-` + `mkdtemp` 随机后缀；不要用固定名字的临时目录（并行跑测试会互相踩，也容易残留）。
- 任务结束把本次创建的子目录删掉；`.tmp/` 空目录本身留着即可（已被忽略）。

## 4. 清理义务

1. **创建者负责清理**：临时目录用 `try/finally` 或测试的 `afterEach` 保证正常/失败路径都删；脚本开头打印临时目录路径，异常退出时也便于人工定位。
2. **进程被强杀后的残留**：下次运行测试或脚本前，顺手检查仓库根和 `.tmp/` 是否有 `app-*` / `.app-*` 残留并删除；不要假设上次一定清干净了。
3. **一次性的手工验证**：停掉隔离服务、关闭临时标签页、删除隔离数据目录和截图目录；不改动默认数据目录。
4. **收尾自检**：
   - 仓库根、`apps/`、`packages/`、`scripts/` 不应出现新的临时文件/目录/截图；
   - `.tmp/` 下本次任务的子目录已删除；
   - 默认 `data/` 未被测试写入（用隔离 `--data-dir` 验证时天然满足）；
   - 在 `design/<feature>.md` 的「验证计划 / 实施记录」里写明用了哪些临时目录/端口以及已清理（现有设计文档的验证记录都按这个写）。
5. **只清理自己创建的东西**：不要删除不认识的 `data/` 内容、`data/acp/`、`*.tmp` 原子写中间文件或别人的 `.tmp/<other-task>/`。

## 5. 写测试 / 脚本时的检查清单

- [ ] 临时目录建在 `os.tmpdir()` 或 `.tmp/` 下，没有用 `process.cwd()` 直接 `mkdtemp` 到仓库根（测试夹具确需避开 `tmpdir` 时走 `.tmp/`）。
- [ ] 目录名用 `mkdtemp` + `app-<purpose>-` 前缀，不用固定路径。
- [ ] `afterEach` / `finally` 中清理，并确保失败路径也会执行。
- [ ] 服务端/浏览器验证使用隔离 `--data-dir` 与随机端口（进程内 `startApp({ port: 0 })` 或 CLI `--port` 随机端口，避免先探端口再释放的竞态），不连正在运行的用户实例，不碰默认 `data/`；进程内集成测试优先用 `createTestEnv`。
- [ ] 一次性脚本用完删除；值得长期保留的脚本才放进 `scripts/` 并注册 npm script。
- [ ] 截图/输出文件不在仓库根或源码目录，验证完清理。

## 6. 仓库内正例与踩过的坑

正例（照做）：
- `scripts/scroll-stability-e2e.ts`：`mkdtemp(join(tmpdir(), "app-scroll-e2e-"))` 放临时数据目录与 Chrome profile，随机空闲端口，`finally` 中停服务并 `rm(tempRoot, { recursive: true, force: true })`。
- 各 `*.test.ts`：`mkdtemp(join(tmpdir(), "app-<purpose>-"))` + `afterEach` 清理，是默认模板。

踩过的坑（不要重复）：
- `apps/server/src/modules/import/service.test.ts` 曾用 `mkdtemp(join(process.cwd(), ".app-import-svc-"))` 在仓库根建临时工作区，正常结束会删，但被中断时就留下 `.app-import-svc-*` 目录；现已改为 `.tmp/app-import-svc-*`。
- Windows 上用 `> nul` 重定向会留下无法直接删除的 `nul` 文件（需 `\\?\` 前缀才能删）；统一用 `$null` / `/dev/null`。
- 手工验证直接对默认 `data/` 发请求会污染真实会话/工作区；始终起隔离实例（进程内 `startApp({ dataDir: mkdtemp临时目录, port: 0 })` 或 `--data-dir .tmp/...`）。
- Windows 上 SQLite 句柄未 `close()` 就 `rm` 临时目录会报 `EPERM`：集成测试直接用 `apps/server/testkit/harness.ts` 的 `createTestEnv`（已内置先 `await app.close()` 再 `rm(..., { maxRetries: 10 })` 的顺序），不要绕过它手写不关库的清理。
- `node_modules` 是 npm 扁平布局且手工软链 `@app/*`：装测试依赖用 `npm install --workspaces=false --ignore-scripts --save-dev <pkg>`，不要直接跑 `pnpm add`（详见 `docs/ai-testing.md`）。
