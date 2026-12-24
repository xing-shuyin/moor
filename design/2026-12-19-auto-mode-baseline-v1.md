# 可信交付自动任务实施基线 v1

- 日期：2026-12-19
- 状态：已确认（**首期实施基线**；首期执行以本文为准）
- 涉及层：protocol / server / web / docs（**engine 不改**）
- 关联：`design/2026-12-17-auto-mode.md`（v1 已实现行为基线）、`design/2026-12-19-auto-mode-v2.md`（目标架构，后置参考）
- 说明：本文是简化后的首期实施基线，只承诺六条可信交付不变量；多模型层、模板管理、自适应、经验闭环、非 git 全事务、全量反证、签名哈希链等增强项一律后置（见 §0.4 与 §9）。

## 0. 文档定位与核心结论

### 0.1 定位

首期只把「可信交付的最小证明链」做硬：验收判据确认后不可写、验收工件由宿主保管并在只读叠加下执行、测试基础设施进入冻结闭包、在干净隔离环境对精确的 `resultTree` 复验、真实工作区只在验证通过后变更、报告如实呈现未验证项与残余风险。模型侧流程保持简单（单写者 executor + 单审阅 reviewer + 可选 finalReview advisory），把复杂度留给宿主的确定性校验与状态机。

### 0.2 首期六条不变量

1. **验收确认后不可写**：验收项、检查、`acceptanceFiles` 在确认时快照；模型只能提出建议，不能写验收工件、冻结闭包或判据。
2. **测试基础设施必须可信**：check 命令与验收引用的测试入口、helper、setup、fixture、snapshot、测试配置必须来自验收 bundle 或确认时冻结的闭包；执行者新增/修改的同类文件不被信任，命中冻结路径即 tamper。
3. **clean room 验证精确 `resultTree`**：只装载交付 tree 的物化内容 + 验收 bundle + 冻结闭包 + 只读依赖；不复制影子脏文件、可写 `node_modules`、未跟踪残留。
4. **弱证据不支撑 `verified`**：`successMarker` / `expect`（contains/notContains/jsonPath）与仅 marker 的脚本只进 caveat；验收项必须由结构化检查（`json` reporter 或 `assertions` 协议）覆盖且 baseline 红 → 交付绿。
5. **真实工作区零写入直到验证通过**：verify-then-ship；只有 clean room 通过并生成不可变交付工件后才允许应用；真实工作区只接受事务化应用（首期仅 git 自动应用）。
6. **报告不撒谎**：`done` ≠ `verified`；assurance、caveats、未覆盖项、审阅跳过/异议、被接受的弱判据必须在报告与 UI 顶部显式展示。

### 0.3 首期范围

- 内置固定 pipeline：单写者 `executor`（`model`）+ 单审阅 `reviewer`（`model` 或 `skip`）+ 可选 `finalReview`（`model` 或 `skip`，advisory）；`draft` 单模型；`checks`/`mutation`/`report` 宿主实现；不支持自定义层编排/模板。
- 人工确认章程、需求/验收项与验收 bundle；确认后快照。
- 冻结依赖闭包（含测试基础设施）与每次检查的只读叠加/篡改检测。
- baseline 分类与检查强度分类；结构化检查协议（`json` 与 `assertions`）。
- clean room 验证 `resultTree`（Node.js 工作区：npm/pnpm/yarn，基于只读依赖缓存；其他生态返回 `environment_blocked`）。
- 不可变 delivery 工件 + manifest + assurance/caveats。
- git 工作区事务化应用、回滚、崩溃恢复与撤销；**非 git 首期只产出 patch/file_bundle 与人工应用指引**，不自动应用、不自动撤销。
- 自动应用默认关闭；仅在 container 沙箱可用、`assurance=verified`、风险 ≤ 策略阈值等门禁全部满足时可启用。
- 交付事件记录（append-only `auto_events`），不做自动校准。

### 0.4 首期非目标 / 延后项

- 多模型 `panel`/`combine`、`adaptive`、`fallback`、调用树面板、成员异议 UI（目标架构 Phase 3 起）。
- 自定义模板 CRUD、`LayerEditor`、经验/指引档案、结果反馈自动校准、`auto_lessons`（Phase 4）。
- 非 git 事务化应用与自动撤销（Phase 4）；全量变异反证（首期抽样 + 风险门禁）；完整哈希链签名与导出协议（首期分节哈希 + append-only 事件；签名后置）。
- 并行候选执行（portfolio）、Harness 自精炼（仅在目标架构文档保留为方向）。
- 自动应用默认开启（默认 `autoApply=false`）。

### 0.5 设计取向：模型侧简单，宿主侧严格

- 模型侧只面对：目标 + 约束 + 验收项/检查 + 工作区 + 上一轮检查结果与审阅意见。执行者仍是自由使用工具的 agent（在沙箱内），不被强制拆成微步骤或输出冗长交接结构；审阅者是只读单会话。
- 宿主侧承担全部复杂度：验收快照与叠加、闭包解析与冻结、临时检查副本、沙箱执行、缓存键、clean room、工件、manifest、assurance、风险门禁、事务应用日志与恢复、报告。
- 判据/验收工件的不可变是「能力边界」不是「流程限制」：执行者可以让实现任意发挥，但不能改考卷；需要改考卷时由人编辑章程重新确认。

## 1. 总体架构与状态机

### 1.1 平面

| 平面 | 首期职责 | 强制边界 |
| --- | --- | --- |
| 控制流 | `AutoRunner` 状态机、暂停/预算/恢复/门禁 | 宿主固定 |
| 可信交付平面 | 验收 bundle/闭包、检查分类、clean room、工件、manifest、风险、事务应用、assurance | 模型/配置不可降低 |
| 执行与审阅平面 | 单写者 executor、单审阅 reviewer、可选 finalReview | 只产出意见，不决定绿灯 |
| 报告与 UI | 确认页、运行保障条、报告、应用确认 | 诚实展示 caveat |

### 1.2 状态与阶段

**顶层 `AutoRunStatus` 保持 v1 不变**（`drafting` / `awaiting_confirm` / `running` / `needs_input` / `paused` / `done` / `failed` / `cancelled`），不新增 `preparing`、`artifact_building`、`verifying_delivery` 等顶层状态，避免牵动既有暂停/恢复/取消/列表逻辑。运行中的子阶段单独记录在 `auto_runs.phase`：

```ts
export type AutoRunPhase = "prepare" | "iterate" | "final_gates" | "artifact" | "clean_room";
```

Delivery 状态独立（`auto_deliveries.status`）：

```text
draft_artifact（工件已生成，clean room 待跑/在跑）
  ├─ verified
  ├─ verified_with_caveats
  ├─ not_verified
  ├─ environment_blocked
  └─ superseded（新 delivery 生成或重新确认章程后的旧工件）
```

`AutoPauseReason` 追加 `"delivery_blocked"`（clean room 未通过或环境阻塞，人可在问题卡选择继续迭代修复 / 编辑章程 / 停止）。

```text
created → drafting → awaiting_confirm → running(phase=prepare)
  → running(phase=iterate) ⇄ needs_input / paused
  → running(phase=final_gates)
  → running(phase=artifact) → running(phase=clean_room)
       ├─ verified / verified_with_caveats → done（delivery 已写入，等待人应用或自动应用）
       └─ not_verified / environment_blocked → needs_input(phase 保留, pauseReason=delivery_blocked) + 问题卡
                                                 ├─ 继续迭代修复 → running(phase=iterate) → 新 deliveryId
                                                 ├─ 编辑章程 → charterRev+1，旧 delivery superseded
                                                 └─ 停止 → failed/cancelled
  → done 后：apply（git 事务）→ applied；undo → rolled_back
```

- `done` 表示循环结束且已有 `verified` 或 `verified_with_caveats` 的 delivery；`done` 不表示 `verified`，报告与 UI 必须同时显示 assurance。
- 启动恢复（`AutoService.init`）：`auto_verifications` 中遗留 `running` 标 `aborted`；phase 为 `artifact`/`clean_room` 的运行按最新 delivery 重跑工件构建/clean room（幂等）；apply journal 未完成的按 §4.6 恢复。
- `auto_runs.delivery_json` 只保存最新 delivery 摘要；历史 delivery 在 `auto_deliveries` 表与 delivery 目录中保留（`superseded` 不删）。

### 1.3 信任边界

| 对象 | 模型/执行者能否写 | 宿主强制 |
| --- | --- | --- |
| 章程检查/需求/验收项/`acceptanceFiles` | 只能建议；确认后不可写 | 确认时快照到 `auto_acceptance_files`；检查前在临时副本还原覆盖 |
| 冻结闭包（测试基础设施） | 不可写 | 确认时快照内容与哈希；每次检查前还原，修改/删除判 tamper，新文件/新引用命中判 closure_violation |
| 真实工作区 | clean room 通过前不可写 | verify-then-ship；无漂移检查 + 写前日志事务应用 |
| 审阅证据锚点 | 模型只输出字符串 | 宿主解析存在性/行号/check/commit/diff/session，并保存片段哈希 |
| manifest / delivery / 验证记录 | 模型不可写 | 分节摘要 + 根哈希；append-only 事件记录 |
| 风险门禁 / assurance / 自动应用条件 | 模型/模板不可改 | 宿主纯函数规则计算 |

## 2. 数据模型与持久化

沿用现有 `app.db`（SQLite，schema v5 已存在 `auto_invocations` 与 `pipeline_json/template_name` 列的中间代码；Phase 0 收口后以本节为准增量迁移到下一版本）。

### 2.1 表

| 表 | 首期设计 |
| --- | --- |
| `auto_runs`（既有，增量列） | `pipeline_json`（固定 pipeline 快照）、`template_name`（首期固定 `"builtin:fixed"`，可空）、`phase`、`delivery_json`（最新 delivery 摘要：deliveryId/status/assurance/risk/resultTree/patchSha256/verifiedAt） |
| `auto_deliveries`（新） | `delivery_id PK`，`run_id` 索引；`base_commit, base_tree, result_commit, result_tree, patch_sha256, format(git_bundle/file_bundle), changed_files_json, manifest_json, manifest_sha256, risk_json, assurance(verified/verified_with_caveats/...), caveats_json, status, reasons_json, created_at, verified_at` |
| `auto_acceptance_files`（新） | `(run_id, path) PK, sha256, content, kind(test/script/config/fixture), source(bundle/bundle_overwrite), created_at`；确认时快照；仅人编辑章程（`charterRev+1`）可更新 |
| `auto_checks_meta`（新） | `(run_id, check_id, subject_tree) PK, baseline_ok, check_class(acceptance-discriminating/regression/weak-static/flaky-unconfirmed/invalid), env_fingerprint_json, updated_at` |
| `auto_verifications`（新） | `id PK, run_id, delivery_id(可空), kind(baseline/clean_room/apply_smoke), subject_tree, sandbox_mode, env_fingerprint_json, ok, summary_json, started_at, finished_at` |
| `auto_invocations`（新，简化） | `(run_id, iteration_idx, path) PK, parent_path, depth, slot, kind, model, status, output_json, error, tokens_json, session_id, started_at, finished_at`（首期固定 pipeline 只记录模型/跳过/宿主检查调用，不做复杂组合树） |
| `auto_events`（新） | `id PK, run_id, at, actor(host/human), type, data_json`，append-only；manifest 记录事件序列摘要哈希（完整哈希链/签名后置） |
| `auto_check_cache`（新） | `cache_key PK, run_id, check_id, result_json, evidence_meta_json, created_at`；缓存键 = `run_id + check_id + subject_tree + bundle_sha + closure_sha + sandbox_mode + env_fingerprint + command_hash` |
| `auto_frozen`（既有） | 闭包冻结行（`run_id, path, sha256, commit_sha, frozen_at`）；冻结内容按 sha256 存到运行目录 `acceptance/blobs/<sha256>`（见 §2.2）；表结构不变 |
| `auto_iterations`（既有，增量列） | `anchors_json`（审阅锚点解析结果）；`audit_json` 存审阅输出 |
| `auto_evidence`（既有） | `meta_json` 记录 `subjectTree/deliveryId/verificationId/checkClass/repeat/commandHash/envFingerprint` |

不新建 `auto_lessons`（P2 以后）；旧数据列不删不改语义。

### 2.2 交付与验收目录

`<dataDir>/auto-runs/<runId>/`：

- `work/`：影子工作区（清理后删除）；
- `acceptance/bundle/`（可选物化）+ `acceptance/blobs/<sha256>`：冻结闭包内容（按哈希寻址，供检查前还原/叠加）；
- `delivery/`：`artifact.gitbundle` 或 `file_bundle/`、`patch.diff`、`manifest.json`、`verification.json`（最新 delivery；旧 delivery 保留子目录 `delivery/<deliveryId>/` 也可）；
- `apply-journal.json`、`apply-backup-<ts>/`（仅 git 应用需要备份时）；
- 清理影子（`cleanupAfterApply`）时**保留** `delivery/`、`acceptance/` 与 manifest/验证记录，保证交付可复验、可撤销（git 备份随应用保留）。

### 2.3 清理与级联

- `discard run`：删除运行记录（`auto_runs` 级联外键删除新表行）+ 整个 `auto-runs/<runId>/` 目录（影子、delivery、acceptance、backup），与 v1 丢弃语义一致；未完成的 apply journal 必须先按恢复流程处理或用 `keepShadow` 语义阻止丢弃（有未完成事务时拒绝丢弃并提示）。
- 验收 bundle/闭包快照随运行保留；`cleanupAfterApply` 不删 delivery/acceptance。

## 3. 分步骤设计

### S0 创建与固定 pipeline

- 创建运行只接受固定 pipeline：`draft`/`executor` = `model`；`checks`/`mutation`/`report` = 宿主实现；`review`/`finalReview` = `model` 或 `skip`（`skip` 仅允许这两个槽位）。`panel`/`adaptive`/`fallback`/自定义模板在首期校验期直接报错「首期未启用」。
- 允许的配置入口：任务创建入参的固定 `pipeline` 覆盖（或后续人编辑章程）+ 设置默认（可选）。优先级：任务创建覆盖 → 设置默认 → 内置固定缺省（全 `model`）。解析结果写入 `auto_runs.pipeline_json`；章程确认后 `charter.pipeline` 为权威。
- 创建/校验失败返回带路径错误（如 `pipeline.review.kind: 首期只支持 model 或 skip`），不创建运行。
- 模板 `template_name` 首期恒为 `"builtin:fixed"`；模板 CRUD/LayerEditor 后置。UI 新建任务页只展示固定 pipeline 说明与「跳过审阅/终审」风险提示（若允许配置）。

### S1 Draft：章程、需求、验收项与验收 bundle 草稿

规划会话（只读单模型）除既有章程字段外，必须输出：

```ts
export interface AutoRequirement {
	id: string;                    // R1…；字母开头，[A-Za-z0-9_-]{1,32}
	text: string;                  // 可核对的需求陈述（≤500 字）
	source?: "goal" | "brief" | "human";
}

export interface AutoAcceptanceItem {
	id: string;                    // A1…
	statement: string;             // 验收陈述（≤500 字）
	requirementRefs: string[];     // 必须引用 charter.requirements 的 id（≥1）
	checks: string[];              // 引用检查 id；与 reviewOnly 二选一
	reviewOnly?: boolean;          // true 时 checks 必须为空，表示只能由审阅/人判断
}

export interface AutoAcceptanceFile {
	path: string;                  // 工作区相对路径，禁止越界/绝对路径/保留名
	content: string;               // 宿主保管的验收工件内容
	kind: "test" | "script" | "config" | "fixture";
}

// AutoCharter 增量（均可选以兼容旧章程；新起草必须带 requirements/acceptance）
requirements?: AutoRequirement[];
acceptanceFiles?: AutoAcceptanceFile[];
verificationInputs?: string[];   // 声明的测试基础设施/夹具目录或 glob（可信输入，确认时展开冻结）
productionRoots?: string[];      // 被测代码根目录（相对路径，如 ["src","apps","packages","scripts"]）
// AutoMilestone 增量
acceptance?: AutoAcceptanceItem[];
```

**Schema 校验（`validateAutoCharter`，错误带字段路径，起草阶段即重试）**：

- `requirements`：非空（新追踪章程）；id 唯一且符合 `[A-Za-z][A-Za-z0-9_-]{0,31}`；text 非空 ≤500；最多 40 条。
- `acceptance`：每个阶段 ≥1 条；item id 在运行内唯一；statement 非空 ≤500；`requirementRefs` 非空且全部存在；每个 `requirementRefs` 至少被引用一次（覆盖全量需求）；`checks` 中 id 必须存在且不重复；`reviewOnly: true` 时 `checks` 必须为空；`reviewOnly` 缺省/false 时 `checks` 非空；最多每阶段 20 条。
- 兼容：`requirements` 与 `acceptance` 都缺失 → 视为旧章程允许读取运行，报告/manifest 标 `acceptanceTracking: "missing"`，assurance 最高 `verified_with_caveats`；只出现其一 → 校验报错。
- `acceptanceFiles`：路径经 `normalizeRelativePath` 校验且不得命中 git 元数据/`.git`/保留名/目录结尾；`kind` 枚举；单文件内容 ≤256KB（UTF-8 字节）；单运行 ≤30 个、总计 ≤2MB；路径不得重复；与工作区已存在文件同名 → 记录 `source: "bundle_overwrite"`，视为验收覆盖声明（确认时覆盖快照）。
- `verificationInputs`：相对路径/目录（以 `/` 结尾）或简单 glob（`*`/`**`，无 `..`、无绝对路径、无否定）；≤30 条；展开后与 `checkFiles`、命令提取文件合计快照 >300 文件或 >20MB → 校验错误（提示收窄到相关测试/夹具）。
- `productionRoots`：相对路径（以 `/` 结尾或精确目录），不得越界；缺省用 `["src","apps","packages","lib","scripts"]`（覆盖本仓库布局）；与 `verificationInputs` 重叠时以「测试基础设施优先」判定为不可信（需要冻结）。
- `pipeline`：按 S0 固定形状校验；未知字段/节点报错。

**验收 lint（非致命，返回 warnings 供确认页展示、写 manifest）**：

- 验收项全部由 `expect`/marker 弱检查支撑；某个需求只被弱检查或 `reviewOnly` 覆盖；
- `reviewOnly` 项占比 >50%；
- `acceptanceFiles` 覆盖/新增了测试入口但对应检查未引用；
- 检查命令引用了不存在且未在 `acceptanceFiles` 提供的文件（硬校验错误：起草/确认失败）；
- 无 `verificationInputs` 且存在测试基础设施引用（提示补齐）。

**规划提示词**要求：先列 requirements（从 goal/brief 拆成可核对陈述），每阶段给 acceptance 项映射、检查 id、新建测试/脚本直接写进 `acceptanceFiles`（内容完整、可直接运行），列出 `verificationInputs`；检查优先使用结构化 `json` 或 `assertions`；明确说明执行者看不到规划过程、不能改验收工件。

**失败**：非法 JSON/校验失败走既有起草重试（最多 2 轮，上一轮错误作为反馈）；仍失败运行失败/等人编辑，不进入执行。

### S2 人工确认与 bundle 快照

确认页必须展示：

- 需求列表与每阶段验收项（statement、requirementRefs、对应 checks、`reviewOnly` 标记）；
- 每条检查的类型/强度初判（`json` / `assertions` 强；`successMarker` / `expect` 弱）、命令与超时；
- `acceptanceFiles` 清单（路径、kind、字节数、是新增还是覆盖已有文件）；
- 预计冻结闭包文件数/字节数（展开 `verificationInputs` + 命令引用文件 + `checkFiles` 后的现有文件）；超过上限的校验错误在此前已报。
- 预算、是否跳过 review/finalReview（若有）、lint warnings。

**宿主动作（confirm 事务）**：

1. 用 `validateAutoCharter` 复验（含 pipeline、bundle、要求追踪）；失败 400 带错误。
2. 将 `acceptanceFiles` 写入 `auto_acceptance_files` 快照（`run_id,path,sha256,content,kind,source`）；把旧 delivery 标 `superseded`（若有）。
3. 解析 `verificationInputs`、`checkFiles`、命令提取文件、`productionRoots`，对工作区现有文件计算闭包快照 → 写 `auto_frozen`（path/sha256/commit_sha=baselineCommit/frozen_at）+ 内容 blob 到 `acceptance/blobs/<sha256>`；已有旧快照按新章程重建。注意：确认时创建影子工作区尚未进行（v1 在首次 step 创建影子），可在 confirm 时在真实工作区读取这些文件（只读）计算哈希与内容；或把冻结计算放进 prepare 第一步但语义上绑定确认时的内容——**推荐**在 confirm 时就计算并保存快照，防止确认后、prepare 前文件被改。
4. `charterRev += 1`；写 `auto_events: { type: "charter_confirmed", actor: "human", data: { charterRev, skippedReview, skippedFinalReview } }`；回答/默认、弱判据接受等后续也写事件。
5. 运行状态 `awaiting_confirm → running(phase=prepare)` 并启动 runner（或 `autoConfirmCharter` 时由回调自动触发同一路径）。

**拒绝/修改**：人工编辑章程（`PATCH /charter`）重新校验并快照、`charterRev+1`、写 `auto_events: charter_edited`；旧 bundle 行按新 `charterRev` 重建（当前表以 run 为键覆盖写），旧 delivery `superseded`。运行驱动中禁止编辑（沿用 v1）。

### S3 Prepare 与 baseline 分类

1. `phase = "prepare"`；创建影子工作区（沿用 v1 `createShadowWorkspace`，baseline commit/tree 记录到 run/delivery 基础信息）；创建隔离 workcell 描述（`sandboxMode`: `local-restricted` 或 `container`；`container` 驱动不可用则本运行按 `local-restricted` 并记录 caveat/warning，策略要求时在 clean room 失败为 `environment_blocked`）。
2. 解析/准备只读依赖缓存（§4.3）：`DependencyProvider.prepare` → `{ ok, cacheDir, envFingerprint }` 或失败（仍允许继续，clean room 阶段会 `environment_blocked`；这里写入 run/delivery `env_fingerprint` 来源）。
3. Baseline 检查：对**临时干净副本**（`baseTree` 物化 + bundle 叠加 + 冻结闭包还原）在沙箱里运行全部 checks（`auto_verifications.kind = "baseline"`, `subject_tree = baseTree`）；结果写 `auto_evidence` 与 `auto_checks_meta`：`baseline_ok`、`check_class` 初值、`env_fingerprint_json`。
4. 分类规则（§4.1）：`acceptance-discriminating` = 结构化（`json` 或 `assertions`）且 baseline 失败；`regression` = 结构化且 baseline 通过；`weak-static` = `expect` 或 `successMarker`/marker；`invalid` = 无结构化输出/解析失败。重复运行不一致 → `flaky-unconfirmed`（baseline 阶段可对结构化检查重复一次以标记）。
5. `phase = "iterate"`，`publish`，继续循环。

**失败**：baseline 失败但属于目标相关检查是正常（要被实现修绿）；环境准备失败（缺依赖缓存/不支持的生态/容器不可用）不阻塞迭代，但会在 clean room 阶段成为 `environment_blocked`（提前在 UI 提示）。

### S4 迭代执行层

- 单写者 executor（`role: "executor"`，工具档=可写影子、bash 可用；走沙箱 workcell 执行）读取 `IterationInput`：章程 + 当前阶段 brief/验收项 + 检查现状（baseline/最新结果/失败摘要）+ 上一轮交接单 + 上一轮审阅意见（not_met）+ 人工留言/回答 + 本轮时间上限。
- 禁止行为：写 `acceptanceFiles` 路径、冻结闭包文件（S5 检测 tamper）；改真实工作区（工具根限定影子）。不强制微步骤；沿用现有 `finish_iteration` 交接单工具（可精简描述但不改结构），预算/超时/取消沿用 v1（模型调用前 guard、后 charge；超时前收尾提醒）。
- 结束后：影子提交（如现有）、写 `auto_invocations`/`auto_sessions`、tokens 入迭代行。

### S5 检查层（宿主权威）

每次执行检查（迭代后、终局、clean room）都必须走同一实现 `runChecksAuthoritative`：

1. **临时检查副本**：把 subject tree（影子 HEAD 或交付 resultTree）物化到临时目录（不直接在影子/真实工作区跑检查；不复制 `.git`、`node_modules`、`.data`、`.app`、未跟踪残留）。依赖按只读缓存（§4.3）物化到副本（链接/复制），不写回缓存。
2. **tamper 检测**（仅对影子/执行后检查）：对比 `auto_frozen` 已知 path 的 sha256 与当前影子；缺失/不一致 → `tamper` 暂停 + 问题卡（恢复冻结版本 / 人接受并刷新快照 / 停止；沿用现有文案与处理），不继续检查。`verificationInputs` 声明的目录/通配下出现冻结清单外的新文件 → `closure_violation`（暂停问题卡：删除新文件 / 人接受并更新 verificationInputs / 停止）。
3. **闭包校验**：对物化后的被检 tree，按 §4.2 解析 roots 的依赖图；可信测试基础设施文件被修改/缺失已由 blob 还原覆盖；若可信测试基础设施依赖了不在 `trusted` 中的测试基础设施/未知文件（新 helper、新 fixture 等）→ `closure_violation`（暂停问题卡：由人批准纳入验证输入或要求执行者移除；不静默放行）。生产代码路径（`productionRoots`）内被测试 import 的新/改文件属被测代码，允许。
4. **叠加还原**：把 `auto_acceptance_files` 的 bundle 内容与 `auto_frozen` 闭包内容（blob）按 path 写回临时检查副本（覆盖执行者版本），保证检查永远跑在「可信验收工件 + 可信测试基础设施 + 被测代码」上。
5. **沙箱执行**：`AutoSandbox.execCheck`（§4.7）：有界超时/输出截断/env 白名单/进程树清理；`container` 模式无网、资源限制；`local-restricted` 为尽力而为并在证据中标注。结构化解析：
   - `reporter: "json"`：沿用 v1 测试框架 JSON 解析（`numTotalTests`/`numPassedTests` 等，需 `minTests ≥ 1`）；
   - `reporter: "assertions"`：解析 stdout 中 `APP_CHECK_RESULT ` 前缀行的最后一个 JSON 对象 `{"assertions": N, "passed": M}`（可附 `failed`/`details`）；通过条件：进程退出码 0、JSON 合法、`assertions ≥ minAsserts`（默认 1）、`assertions > 0`、`passed === assertions`；解析失败/数量不足/断言失败分别给明确 failure reason（新增 `assertions_failed`）；
   - `minTests: 0 + successMarker`：marker 子串匹配（弱，分类 `weak-static`）；
   - `expect`：静态文件断言（弱，`weak-static`）。
6. **证据与缓存**：每条结果写 `auto_evidence`（`meta` 含 `subjectTree/checkClass/repeat/commandHash/envFingerprint/sandboxMode/bundleSha/closureSha`）。同缓存键（§2.1）命中已有结果时复用并标注 `cached`（仍带原 evidenceId）；缓存键包含 bundle/closure/sandbox/env/command，缺一不可。检查失败输出截断存储（沿用 64KB 上限）。
7. **返回** `AutoCheckResult[]`（协议扩展可选字段 `checkClass?`、`basis?: "fresh"|"cached"`，由宿主填充）。

**tamper/closure_violation 处理**：暂停 `needs_input` + 问题卡（`meta.kind: "tamper" | "closure_violation"`），选项：还原/清理并继续、接受并刷新快照（仅 tamper 且仅人可确认，写 `auto_events`、`charterRev` 不变或 +1 按 v1 惯例）、停止。未处理前不触发审阅/阶段完成。

### S6 单审阅与宿主锚点解析

- 固定单审阅（`review` = `model` 或 `skip`；role `auditor`，只读工具 + `run_checks` 可在临时检查副本/沙箱允许重跑章程检查）。提示词沿用 `buildAuditPrompt`（含 charter/阶段 brief/检查结果/diff/handover/既有 previousInvalid）；要求输出合法 `AutoAuditResult` JSON（`verdict/concerns/outOfScope/summary`，可选 `suggestedChecks` 建议检查仅进报告，不自动执行）。
- **锚点解析** `resolveEvidenceAnchors(result, ctx)`（宿主 IO）：
  - `path:line`（如 `src/foo.ts:42`）：路径在审阅范围 snapshot 中存在、行号 1..lines；读取该行 ±2 行，记 `excerptSha256`；
  - `check:<id>` 或裸 check id：id 必须存在于章程 `checks`；
  - `commit:<sha>`：在影子/交付仓库可解析（≥7 位前缀）；
  - `diff:<path>`：必须在本次审阅 diff 的变更文件列表；
  - `session:<id>`：必须存在于 `auto_sessions`；
  - `entire:<path>` / 其他格式：首期不接受，除非是上述之一。
- 任一条 concern 锚点解析失败 → 本次输出按非法处理：`model` 层 `maxAttempts`（2 次）重试，重试提示词写明无效锚点（如「evidence "foo.ts:999" 行号越界」）；仍失败 → 降级为 `needs_human` 合成结论（保留 `session:<lastSessionId>` 证据），不进入阶段完成。解析结果写 `auto_iterations.anchors_json` 与 manifest `reviews[].anchors`（`{ raw, resolved, kind, target, excerptSha256? }`），UI 以文本/列表展示（点击定位跳转后置）。
- 审阅失败（会话超时/错误/输出非法）沿用 v1 处置：重试后降级 `needs_human` 问题卡；取消/暂停/关闭按现有中止逻辑。
- 多模型会审/汇总/成员异议 UI 后置：协议保留可选字段（`members?/combine?/dissent?`）但首期不产出；报告只需处理单审阅。

### S7 循环控制与阶段门

- 规则沿用 v1：`not_met` 回灌下一轮 executor 提示词；`needs_human` 问题卡暂停；预算/停滞（连续 3 次无改善）/连续失败/错误熔断暂停并出问题卡；`review:"ask"` 阶段完成前等人确认（沿用）。
- **阶段门**：当前阶段全部检查通过（结构化与弱检查都通过，但弱检查只作辅助）+ 审阅结论 `met`（或 `review=skip` 且人已接受跳过）+ 无未解决阻断问题 → `completeMilestone`（冻结新增文件哈希属于验收闭包？`completeMilestone` 不再需要“通过后冻结执行者新写的测试”：验收工件已在确认时冻结；仅把阶段期间新出现的经过人白名单的闭包文件写入快照，否则由 S5 处理）→ 下一阶段。
- `review=skip`：不调用审阅模型直接进入阶段完成；写 `auto_events: review_skipped` 与 manifest/报告 caveat；**高/极高风险**（终局按交付风险判定）下 skip 不满足门禁。
- `not_met` 达 `maxAuditsPerMilestone` → 问题卡（继续重置计数/停止），沿用 v1。

### S8 终局门

`phase = "final_gates"`，在临时干净副本（`baseTree` 或当前影子 tree 物化 + bundle/closure 叠加 + 只读依赖）上：

1. **done 检查**：运行 `charter.done` 全部检查（含结构化 + 弱检查），并做 clean re-run：对 `done` 与 `acceptance` 关联检查重复 `stabilityRuns` 次（默认 2，策略 1–3；首次通过 + 确认）。一次失败即不通过；通过/失败不一致 → 标 `flaky-unconfirmed`，写问题卡（继续迭代修复/编辑章程/停止），不生成 delivery。
2. **抽样反证**：对「高风险相关或抽样的」`acceptance-discriminating` 且 `cmd` 的检查做变异/基线回退反证（在临时干净副本上，不动影子/真实工作区；沿用 v1 `proveCheck` 的改坏实现/回退候选实现到 baseline → 必须红 → 还原 → 必须绿）：结果 `proven | too_weak | dirty | not_proven`（未抽样/不适用= `not_proven`）。`too_weak` → 问题卡（接受为待复核弱判据 → `auto_events: weak_criterion_accepted`，或编辑章程/停止）。`dirty` → 问题卡（重试/停止）。
3. **finalReview（可选）**：`finalReview` = `model`（advisory，`finalAudit: true`，只读，输出走锚点解析）或 `skip`；skip 写 caveat；high/critical 要求 finalReview 实际执行（skip 不满足门禁）。
4. 记录证据绑定 `subjectTree`（终局使用当前影子 HEAD tree）与反证副本哈希；检查结果缓存键包含 subject tree。
5. 门禁不通过（done 检查失败/反证未 proven 且未接受/审阅非 met/未解决 needs_human）→ 问题卡/回退迭代（沿用 v1：迭代修复或停止）；通过 → `phase = "artifact"`。

### S9 构建不可变交付工件

**前置**：终局门通过（done 检查稳定通过、验收项覆盖按 lint/分类记录、抽样反证 proven 或人已接受 `too_weak` 入事件、finalReview 执行或按规则记录 skip、所有阶段 `done`）。

```ts
export interface AutoDeliveryArtifact {
	deliveryId: string;             // dlv_<id>
	runId: string;
	baseCommit: string;             // 影子 baseline 提交
	baseTree: string;
	resultCommit: string;           // 交付提交（当前影子 HEAD；可用 commit-tree 保证 tree 精确）
	resultTree: string;             // 一切验证的主体
	patchSha256: string;
	changedFiles: Array<{ path: string; status: "added" | "modified" | "deleted"; sha256: string | null }>;
	format: "git_bundle" | "file_bundle";
	createdAt: number;
}
```

- 生成 `resultCommit`/`resultTree`：若影子 HEAD 尚非交付提交，可在影子仓库用 `git commit-tree` 基于当前 worktree 快照创建（信息含 runId/deliveryId/短计划摘要），确保 resultTree 与文件清单一致；计算 `patch.diff`（`baseTree..resultTree`）及 sha256；`changedFiles` 来自 `git diff --name-status` + 文件哈希。
- `format`：真实工作区为 git 仓库 → `git_bundle`（`git bundle create artifact.gitbundle baseCommit..resultCommit`；写入 delivery 目录）；非 git / 无法 bundle → `file_bundle`（按 resultTree 物化变更文件 + 删除清单 `manifest.files`）。
- 写 `auto_deliveries` 行（`status = draft_artifact`，assurance 待定，risk 先算）；`run.delivery_json` 更新摘要；`auto_deliveries` 插入前把同 run 旧 delivery 标 `superseded`。
- `phase = "clean_room"`，进入 S10。工件一旦写入不可变（仅状态字段更新）。

### S10 Clean Room 验证与 Assurance

1. **Clean room 构建**：全新临时隔离工作目录（或容器内目录）：物化 `resultTree` 到干净树（不含 `.git`、影子 node_modules、缓存、data、未跟踪残留）；叠加 `auto_acceptance_files` bundle 与冻结闭包 blob（覆盖同名）；按 `DependencyProvider` 从**只读依赖缓存**物化依赖（禁止使用影子可写 `node_modules`）；写入 runner。
2. **环境指纹**：`envFingerprint = { nodeMajor/version, platform, arch, packageManager, lockfileSha256, cacheDigest, sandboxMode, containerImageDigest? }`；写 `auto_verifications.env_fingerprint_json`；失败/缺失记 `environment_blocked`。
3. **执行**：在 clean room 沙箱里按 `stabilityRuns` 重跑全部 `done` 检查 + 所有验收项关联检查 + `regression` 检查（同 S5 的副本/沙箱/结构化解析/缓存；缓存键含 subjectTree=resultTree、sandboxMode、envFingerprint）。检查命令同 S5（bundle/闭包已在树内只读）。记录 `auto_verifications`（`kind="clean_room"`, `subject_tree=resultTree`, `delivery_id`, `ok`, `summary_json` 含每条检查结果/evidenceId/repeat）与 `auto_evidence`（meta 绑定 `subjectTree/deliveryId/verificationId`）。
4. **结果判定**：
   - 任一检查失败（含一次不稳定/flaky）→ `status = "not_verified"`，写 reasons/evidence；问题卡（继续迭代修复/编辑章程/停止）；不应用、不写真实工作区；
   - 环境无法只读准备（依赖缓存缺失/不支持生态/容器不可用）→ `status = "environment_blocked"`，给出具体原因与所需准备；问题卡；不应用；
   - 全部通过且稳定 → 按 §4.5 计算 `assurance`（`verified` / `verified_with_caveats`）与 `risk`（§4.4 `assessDeliveryRisk`），写 `auto_deliveries` 状态、assurance、caveats、risk、`verified_at`、manifest（§S11）；`run.status = "done"`（只有 verified / verified_with_caveats 才置 done），`run.finishedAt`、`delivery_json` 更新，写事件 `delivery_verified`；`publish`。
5. **幂等/恢复**：clean room 可重入（同一 deliveryId/resultTree 重跑生成新 verification 记录，旧记录保留）；启动时 `running` verification 标 `aborted` 后从 `phase=clean_room` 重新运行。
6. **自动应用**（仅当 §4.4 门禁全部满足且 `settings.auto.autoApply=true`）：`handleRunStopped` 在 run 达 `done` 后调用 auto-apply；不满足则保持 `awaiting_apply`（UI「可手动应用」）；自动应用默认关闭。

### S11 Manifest 与报告

**Manifest**（`buildDeliveryManifest(deliveryId)` 纯函数，规范 JSON：键排序、无多余空白；下载/存 `delivery/manifest.json`；`manifest_sha256` 写 `auto_deliveries` 与报告）：

分节 `run / charter / pipeline / acceptance / verification / reviews / humanActions / environment / risk / assurance`，另有 `sections`（每节 canonical JSON 的 sha256）与 `rootSha256`：

- `run`：runId/goal/baseCommit/baseTree/resultCommit/resultTree/patchSha256/changedFiles。
- `charter`：charterRev/charterSha256/requirements/checks/acceptance 项/milestones/budget/`acceptanceTracking`。
- `pipeline`：pipelineSha256（固定 pipeline 快照）/skippedReview/skippedFinalReview。
- `acceptance`：bundleSha256/bundleFiles(path,sha256,source,kind)/closureSha256/closureFiles/verificationInputs/productionRoots/baseline/classification/closureViolations。
- `verification`：cleanRoom（verificationId、subjectTree、sandboxMode、envFingerprint、ok、repeatResults）；evidence（evidenceId、sha256、kind、checkId、subjectTree）；mutationProofs；flaky。
- `reviews`：每次审阅（iterationIdx、verdict、concerns、anchors resolved/excerptSha256、skipped 标记、finalReview）。
- `humanActions`：`auto_events` 中关键事件列表（seq、at、actor、type、data 摘要）+ 事件摘要哈希（sha256 of canonical events slice）。
- `environment`：app/engine 版本、node、os、sandboxMode/driver、modelTargets（role、provider、resolvedId、版本/指纹能取则取，取不到 `unknown`）。
- `risk` / `assurance` / `caveats`。

**威胁模型写明**：首期 append-only 事件 + 分节哈希 + 根哈希，用于发现 manifest/交付记录/证据索引的意外或局部事后修改；不防拥有完整 DB/磁盘写权限的攻击者；不提供数字签名或时间戳锚定（后置）。

**报告/UI 固定结构**（`AutoReport` 增量字段）：

```ts
assurance?: "verified" | "verified_with_caveats" | null;   // 未验证/失败为 null
delivery?: { deliveryId; status; assurance; risk?: AutoDeliveryRiskProfile; resultTree; patchSha256; manifestSha256; caveats: string[]; verifiedAt? };
acceptanceMatrix?: Array<{ itemId; statement; requirementRefs; checks: Array<{ checkId; classification; baselineOk; finalOk; evidenceId; ok }>; status: "verified"|"unverified"|"review_only"|"human_accepted" }>;
residualRisks?: Array<{ kind: string; text: string; evidence?: string }>;
caveats?: string[];
```

报告顶部保障条（assurance 徽标、风险等级、deliveryId/resultTree 短哈希、沙箱模式、应用状态），随后依次：已验证什么（验收矩阵 + 检查分类 + clean room + 反证/未抽样）；没验证什么/需人判断（reviewOnly、弱判据接受、未覆盖 brief、跳过审阅、异议、版本 unknown、环境 caveat、closure/acceptanceTracking 降级）；改动范围（按验收项/文件/风险类别分组、范围外文件与依赖变化标红）；审阅记录（结论/锚点文本/跳过说明）；应用区（门禁原因/方式/撤销说明/自动应用策略）；底部复验命令/manifest 下载。「未验证」时不得用绿色完成形态展示。

### S12 事务化应用与撤销（首期：git 事务，非 git 人工）

**前置条件（缺一即拒绝，返回明确原因）**：

1. 最新 delivery 状态为 `verified` 或 `verified_with_caveats`（`not_verified`/`environment_blocked`/`draft_artifact` 拒绝）；
2. 自动应用额外要求：`settings.auto.autoApply=true`、`assurance === "verified"`、`sandboxMode === "container"`、`risk.level ≤ policy.autoApplyMaxRisk`（默认 `low`，上限 `medium`）、无 caveats、无未覆盖验收项、无跳过审阅、无弱判据接受；
3. 真实工作区为 git 仓库且与 `baseCommit/baseTree` 匹配：`workspace drift`（HEAD 不匹配 base commit 或交付触及路径与基线不同/未清理）→ 拒绝并报告 `workspace_drift`，不猜不合并；非 git 工作区 → 不自动应用（返回人工应用指引，见下）；
4. 没有未完成的 `apply-journal.json`（先恢复/清理）；同一工作区无并发事务（DB/文件锁）。

**git 应用（写前日志）**：

1. 准备：把 artifact 中的提交对象导入真实仓库对象库（`git bundle unbundle` 或 `git fetch <bundle> <ref>`，仅写对象，不动工作区/引用）；校验 `tree(resultCommit) === resultTree` 且 `patchSha256` 匹配。
2. 写 `apply-journal.json`（`<dataDir>/auto-runs/<runId>/`）：`{ phase: "prepared", originalHead, originalBranch, targetBranch: "auto/<short>", targetCommit: resultCommit, resultTree, deliveryId, manifestSha256, startedAt }` 并落盘（fsync 尽力）；写 `auto_events: apply_started`。
3. 切换：`git checkout -B auto/<short> <resultCommit>`（新分支并签出，保持 v1 语义）。成功后 journal `phase = "applied"`，更新 `run.apply`（含 deliveryId、manifestSha256、originalBranch/Head、resultCommit、at、backupPath?）与事件 `applied`。
4. **应用后冒烟**：在真实工作区跑一遍轻量 `done` 检查（非权威；或只跑配置的 smoke 子集）；失败说明真实环境与 clean room 不一致 → 立即按 journal 回滚（checkout 原分支/HEAD，保留 auto 分支或删除）并写 `run.apply.status = "rolled_back"`、事件；报告环境差异与证据。冒烟成功仅记录，不提升 assurance。
5. **启动恢复**（`AutoService.init` 最先于常规恢复）：扫描未完成 journal：
   - `prepared` 且 HEAD/originalBranch 未变：删除 journal，写 `apply_failed` 事件（工作区未动）；
   - 分支/HEAD 已指向 `auto/<short>`/targetCommit 且 worktree 与 resultTree 一致：补记 `applied`（或若在冒烟前崩溃则补跑冒烟）；
   - 切换半截/树不一致：`git checkout -f originalBranch`（或 `git checkout --detach originalHead`）+ `git reset --hard originalHead`，清理 auto 分支若指向 target，写 `apply_rolled_back` 事件；
   - 恢复动作写事件并在 UI 显示。
6. **撤销**：仅当真实工作区当前 `HEAD === run.apply.resultCommit` 且当前分支为 `auto/<short>`（worktree clean）时自动撤销：checkout 回 `originalBranch/originalHead`（不存在则 detach），删除/保留 auto 分支（按 settings 或保留供参考；journal 标 rolled_back），写事件与 `run.apply.status = "rolled_back"`；若用户已继续修改（HEAD 不同/脏树/分支不同）→ 409 返回冲突文件/状态与反向补丁，不覆盖用户改动。
7. **非 git 首期**：apply 接口返回人工应用包信息（`delivery/file_bundle/` 路径、`patch.diff`、删除清单、应用的 shell/手动步骤与校验说明）；不写真实工作区、不自动撤销。delivery 仍可 clean-room verified（`file_bundle`），报告显示「请按指引人工应用」。

### S13 交付后闭环（首期简化）

- `POST /api/auto/runs/:id/outcomes`：记录 `type: "defect_marked" | "ci_failed" | "note"` + `text`/可选关联信息，写 `auto_events`（actor=human）；仅记录，不自动改判据/经验。
- 报告/UI 可显示「已撤销」「已应用」「有漏检标记」；模板/审阅者统计与经验库后置。
- 同一 delivery 不可重复应用（已 applied 再 apply 返回 409 或幂等返回当前状态）；撤销后可再次应用（若仍是当前 workspace 匹配 base 且 delivery 未 superseded）。

## 4. 关键子设计

### 4.1 结构化检查协议与检查强度

| 类型 | 校验/解析 | 分类 | 证据力 |
| --- | --- | --- | --- |
| `json`（测试框架） | 沿用 v1：`reporter: "json"`、`minTests ≥ 1`，解析 `numTotalTests/numPassedTests/numFailedTests`；可用数 ≥ `minTests`、失败 0、退出码 0 | baseline 失败 + 交付稳定通过 → `acceptance-discriminating`；baseline 通过 → `regression` | 强 |
| `assertions`（通用结构化） | `reporter: "assertions"`、`minAsserts`（默认 1，≥1）；stdout 中最后一个 `APP_CHECK_RESULT <json>` 行 → `{assertions, passed, failed?}`；要求退出码 0、`assertions ≥ minAsserts`、`passed === assertions`；解析失败 `reporter_parse_error`，断言不符 `assertions_failed`（新增失败原因） | 同上 | 强 |
| `successMarker`（`minTests:0` + markercmd） | v1 规则（精确子串、退出码 0） | `weak-static` | 弱 |
| `expect`（contains/notContains/jsonPath） | v1 规则 | `weak-static` | 弱 |

- 检查强度分类是宿主派生数据（`auto_checks_meta` + 结果字段），写进报告矩阵与 manifest；弱检查不单独覆盖验收项。
- 新规划提示词给出 `assertions` 输出片段示例（Node/Python/Shell 均可打印该行），不再强迫所有任务使用测试框架 JSON。

### 4.2 验收 bundle 叠加与冻结闭包

**确认时快照**：

- `trusted` = bundle 文件（`auto_acceptance_files`，宿主持有内容）+ 冻结闭包文件（`auto_frozen` 现存文件：`acceptanceFiles` 路径、`checkFiles`、命令提取文件、`verificationInputs` 展开的现有文件、测试入口静态依赖闭包、测试配置等）。闭包文件内容按 sha256 存 blob。
- `verificationInputs` 展开在确认时执行并快照（文件列表 + sha256），后续新增匹配文件视为执行者新写入（见下）；目录声明同时冻结「已有内容」和「不得新增」语义。
- `productionRoots` 默认 `["src","apps","packages","lib","scripts"]`（可由章程覆盖）；不在 trusted 且不在 productionRoots、也非 bundle 的文件视为未知类型（保守拒绝，提示加入 productionRoots 或 verificationInputs / 让执行者移出）。

**每次检查前**（对临时检查副本）：

1. 物化 subject tree（不含 `.git`/node_modules/ignored 残留；随后按 §4.3 物化只读依赖）。
2. 把 bundle 与冻结闭包内容写回对应路径（覆盖副本中来自执行者的版本）。
3. **tamper 检测**（对照影子原树）：冻结闭包 path 缺失或哈希不一致 → `tamper`；`verificationInputs` 声明的目录/glob 下出现冻结清单外的新文件 → `closure_violation`。
4. **依赖图校验**（对还原后的树）：roots = 命令引用的文件、`checkFiles`、bundle 路径、`verificationInputs` 展开文件；静态解析相对 import/require（TS/JS）与已知配置引用，解析 tsconfig `paths` 别名（基础实现：读 `tsconfig.json`/`jsconfig.json` 的 paths，无法解析则保守）；遍历依赖：
   - 命中 trusted（bundle/冻结闭包）→ ok；
   - 不在 trusted、路径在 productionRoots 且不是测试基础设施 → 被测代码，允许；
   - 测试基础设施文件（`*.test.*`、`*.spec.*`、`__tests__/`、`test/`/`tests/`、`helpers/`、`fixtures/`、`__snapshots__/`、`setup*`、`vitest.config.*`、`jest.config.*` 等模式）但不在 trusted → `closure_violation`；
   - 其他未知路径 → `closure_violation`（保守拒绝，报告列出文件与原因；人可把该路径加入 `verificationInputs`/`checkFiles` 或调整生产根目录）。
   - 解析不到的相对引用（动态/别名失败）→ `closure_violation`（说明文件与引用）；动态 `fs` 读取不在静态图内属已知局限，由 `verificationInputs` 显式列夹具目录 + clean room 抵消；limitation 写进威胁模型/文档。
5. 通过后在沙箱运行检查；结果缓存键（§2.1）。

**校验限制**：冻结闭包展开超过 300 文件/20MB → 确认时报错，要求收窄 `verificationInputs`/`checkFiles`。`auto_frozen` 旧语义（通过后冻结执行者新写文件）在首期废弃：新增/修改测试基础设施一律不被接受，除非人编辑章程/加入 `verificationInputs` 后重新确认（新快照）。

### 4.3 只读依赖准备与 clean room 环境

**首期支持范围明确为 Node.js 工作区**（`package.json` + 以下 lockfile 之一：`package-lock.json` / `pnpm-lock.yaml` / `yarn.lock`）。其他生态或缺失 lockfile → `environment_blocked`（诚实的范围边界，不做假通过）。

- `DependencyProvider` 接口（`io/deps.ts` 或 `sandbox.ts` 内）：
  - `detect(workspaceRoot)` → `{ kind: "node-npm"|"node-pnpm"|"node-yarn"|"unsupported", lockfile, lockfileSha256, packageManager }`。
  - `prepareCache(workspaceRoot, detectResult)`：以 `cacheKey = sha256(lockfileSha256 + package.json(s) + packageManager + nodeMajor + platform/arch)` 定位 `<dataDir>/auto-deps-cache/<cacheKey>/`；不存在时从真实工作区现有 `node_modules`（含 workspace 子包的 node_modules）**只读快照复制**到缓存并记录 `cacheDigest`；真实工作区没有安装依赖 → 准备失败（首期不联网安装；容器模式亦同，不自动 pull/install）。缓存目录之后视为只读（写保护/只读属性尽力而为，宿主不修改）。
  - `materialize(cacheDir, targetRoot, { mode })`：把缓存依赖复制/硬链接到 clean room 副本（`node_modules`），并把工作区内部包链接（`@app/*` 等 workspaces 包）指向 clean room 内的源码目录（复用 `shadow.ts` 的 workspace 链接重映射逻辑，但目标是 clean room 而不是影子）；容器模式下在容器内挂载只读缓存 + clean room 工作目录。
  - `envFingerprint`：`{ nodeVersion, platform, arch, packageManager, lockfileSha256, cacheDigest, sandboxMode, containerImageDigest? }`。
- 缓存来源诚实标注：首期缓存来自本机现有安装，`cacheDigest` 用于可复现/对比；它降低「脏影子 node_modules 被写穿」风险，但不等同于从 lockfile 全新安装的可信供应链验证（fresh install/container 镜像验证后置）。`cacheDigest` 不一致/缺失 → `environment_blocked`（要求先完成本机依赖安装或配置容器缓存）。
- 其他生态、monorepo 之外的全局工具依赖 → `environment_blocked` 并给出原因与建议；不跳过依赖准备直接跑检查。

### 4.4 风险画像与门禁矩阵

```ts
export type AutoDeliveryRisk = "low" | "medium" | "high" | "critical";
export type AutoRiskCategory = "deps" | "lockfile" | "ci" | "build" | "auth_crypto" | "migration" | "binary" | "network" | "infra" | "protected_path" | "core_code" | "config" | "docs" | "tests";
export interface AutoDeliveryRiskProfile { level: AutoDeliveryRisk; categories: AutoRiskCategory[]; reasons: string[]; }
export interface AutoDeliveryPolicy {
	protectedPaths: string[];          // 默认示例：".github/**","**/*.lock","package-lock.json","pnpm-lock.yaml","yarn.lock",".gitlab-ci.yml","Dockerfile*","**/migrations/**","**/auth/**","**/crypto/**","**/*.pem","**/*.key"
	autoApplyMaxRisk: "low" | "medium"; // 默认 "low"
	requireContainerForAutoApply: boolean; // 默认 true
	stabilityRuns: 1 | 2 | 3;           // 默认 2
	mutationProofMode: "risk" | "always" | "off"; // 默认 "risk"（high/critical 必做；其他可选）
}
```

- 风险由宿主纯函数 `assessDeliveryRisk(artifact, charter, policy)` 按 `changedFiles` 路径与内容规则确定性计算并写 reasons：`critical` = 依赖清单/lockfile 变化、CI/发布脚本、认证/加密/密钥、数据库迁移、二进制/可执行、受保护路径、新网络/外部命令脚本；`high` = 核心源码大改（>800 行或 >25 文件）、构建/测试配置、删除测试、大幅删除代码、公共 API；`medium` = 常规源码/配置小改；`low` = 仅文档/注释/样式/测试新增等低风险路径（默认策略保守，可按 `protectedPaths` 配置）。`high/critical` 同时用于终局反证与审阅门禁。

| 风险 | 审阅要求 | finalReview | 抽样反证 | 允许 skip？ | 应用方式 |
| --- | --- | --- | --- | --- | --- |
| `low` | 单审阅 `met`（skip → caveat，不满足 verified） | 可 `model` 或 `skip`（skip→caveat） | 可选（`mutationProofMode="risk"` 时不做） | 允许，记 caveat | 人审应用（`verified` 或 `verified_with_caveats`）；自动应用需 `verified`+container+策略允许+`autoApply=true` |
| `medium` | 单审阅 `met`（skip→caveat） | 同 low | 可选 | 允许，记 caveat | 同 low；自动应用要求 `autoApplyMaxRisk≥medium`（默认 low 不允许） |
| `high` | 单审阅必须 `met` | 必须实际执行（skip 不满足） | 必须做且 `proven`（`too_weak` 人接受后仅可 `verified_with_caveats`，不可自动应用） | 不允许（skip → 门禁失败/不 verified） | **仅人审应用**（自动应用禁止；`verified_with_caveats` 可人工应用但需显式确认） |
| `critical` | 必须 `met` | 必须实际执行 | 必须 `proven`（同上） | 不允许 | **仅人审应用**，确认弹窗展示 critical 原因并二次确认 |

- `verified` 的完整定义见 §4.5；自动应用条件同时写入门禁函数 `canAutoApply(run, delivery, policy, settings)`（可单测）。
- 配置文件 `settings.auto.deliveryPolicy`（默认值由 `DEFAULT_DELIVERY_POLICY` 提供，settings 归一化）；策略不可被模型/模板修改；确认页/报告展示生效策略摘要。

### 4.5 Assurance 判定规则

| 等级 | 条件（全部满足） |
| --- | --- |
| `verified` | ① delivery 工件已生成且 `status=draft_artifact` → clean-room `ok` 且 `stabilityRuns` 一致（无 `flaky-unconfirmed`）；② 所有 `done`、`regression` 与验收项关联检查通过；③ 每个 `requirement` 至少被一个 `acceptance` 项覆盖，且该项所有非 `reviewOnly` 证据由 `acceptance-discriminating` 结构化检查通过构成（无 `reviewOnly` 缺口、无未覆盖需求、无仅靠 `weak-static`/`reviewOnly` 的项，除非人已接受并记 caveat）；④ 无未解决 `not_met`/`needs_human` 审阅意见；`review` 与 `finalReview` 均实际执行（非 skip）且解析成功；⑤ 无 `too_weak` 被接受的弱判据；⑥ 风险门禁满足（high/critical 的抽样反证 proven、review met、未 skip）；⑦ `sandboxMode === "container"`；⑧ 无 `closure_violation`/未解决 tamper。 |
| `verified_with_caveats` | ① clean-room 通过且稳定（无 flaky）；② 无未解决的阻断性问题（无 unresolved `not_met`/`needs_human`；clean-room 失败不属于此级）；③ 存在至少一条 caveat：`local-restricted` 沙箱；跳过 `review` 或 `finalReview`（仅 low/medium）；`reviewOnly`/未覆盖验收缺口经人确认（`human_accepted`）；`too_weak` 被接受；`finalReview=skip`；旧章程无追踪；受检环境/模型版本 `unknown`；`acceptanceFiles` 空/无 bundle 旧流程。`caveats[]` 逐条列出。 |
| `not_verified` | clean room 失败/不稳定（flaky）/任一必需检查失败/验收缺口未获接受/反证 dirty/未生成工件但被请求验证等；`status="not_verified"`，不可应用（人可通过继续迭代生成新 delivery）。 |
| `environment_blocked` | 只读依赖缓存无法准备、生态不支持、容器要求但驱动不可用、环境指纹缺失；不猜不跳过；不可应用。 |

- `assurance` 由 `computeAssurance(delivery, evidence, policy)` 纯函数计算并写 `auto_deliveries.assurance`；不得由 UI/模型直接设置。
- 自动应用：`settings.auto.autoApply === true` 且 `assurance === "verified"` 且 `sandboxMode === "container"` 且 `risk.level ≤ deliveryPolicy.autoApplyMaxRisk` 且 `deliveryPolicy.requireContainerForAutoApply` 满足且无 caveats/缺口/弱判据接受且工作区无漂移且无未完成 journal。默认 `autoApply=false`。

### 4.6 事务应用与恢复细节

见 S12。补充：

- `apply-journal.json` 字段固定：`phase: "prepared" | "applied"`、`runId`、`deliveryId`、`manifestSha256`、`resultTree`、`originalHead`、`originalBranch`、`targetBranch`、`targetCommit`、`startedAt`、`updatedAt`。所有写入用临时文件+rename/fsync 尽力。
- 启动恢复顺序：先于会话/迭代恢复处理 journal；恢复失败重试保留日志并标记 `apply.status="failed"` + 报告人工处理，不静默继续。
- `applyRun` 同步返回 `AutoRunDetail`（含 apply 记录）；非 git 返回 409 `manual_apply_required` + 指引（报告中也含指引）。
- `undoApply` 成功后 `run.apply.status="rolled_back"`，事件 `undo`；不删除 delivery 记录，可重新 apply（若 workspace 匹配）。

### 4.7 沙箱能力矩阵

| 能力 | `local-restricted`（首期默认可用） | `container`（有 docker/podman 时可选） |
| --- | --- | --- |
| cwd 限定 / env 白名单 / 进程树清理 / 超时 | 已有 + 进程树清理（任务管理/子进程组尽力） | 强制 + 容器回收 |
| 资源上限（CPU/内存/PID/磁盘） | 尽力（目录并清理）；不承诺强制 | 强制（CPU/memory/PID/磁盘限额） |
| 无网络 | 尽力（deny 表/不传代理）；不承诺强制 | 默认 `--network none` |
| 秘密不可读 | 模型/检查 env 白名单；敏感路径不传给模型；尽力而为 | 不挂载宿主秘密；env 白名单 |
| 只读验收 bundle/依赖缓存 | 临时副本还原 + 只读缓存复制（SHA 校验） | 只读挂载/复制只读 |
| 自动应用 | **禁止** | 策略允许且门禁满足时可 |
| assurance 上限 | `verified_with_caveats` | `verified` 可达（门禁满足时） |

- `container` 驱动首期 Phase 2 实现（接口与能力矩阵 Phase 1 先落）：调用系统 `docker`/`podman` CLI（不新增 npm 依赖）；镜像/运行时不可用 → 记录 `environment_blocked`（当策略要求容器时）/ 否则按 `local-restricted` 并标 caveat。镜像 digest 进 `envFingerprint`。
- 沙箱抽象：`io/sandbox.ts` 定义 `AutoSandbox`（`materializeTree`, `execCheck`, `execModelBash` 通过 workcell/backend 适配, `cleanup`, `fingerprint`）；`local-restricted` 基于现有 `LocalExecutionBackend`/临时目录/`checks.ts`；`container` 提供相同接口。

## 5. 协议、API、UI 与模块

### 5.1 `packages/protocol` 增量（首期）

- 层/管道（固定形状）：`AutoFixedLayerNode = { kind: "model"; model?: string; thinkingLevel?: string } | { kind: "host"; impl: string } | { kind: "skip" }`；`AutoPipeline`（draft/executor/review/finalReview 可配 model/skip 仅审阅层；其余固定）；`AutoCharter.pipeline?`；`CreateAutoRunInput.pipeline?`（可选固定 pipeline 覆盖）。**Phase 0 收口：移除/停用 WIP 的 `panel/adaptive/fallback` 与模板类型开放入口**（目标架构类型可在文档保留，不在首期协议出口暴露）。
- 章程/验收：`AutoRequirement`、`AutoAcceptanceItem`、`AutoAcceptanceFile`；`AutoCharter.{requirements?, acceptanceFiles?, verificationInputs?, productionRoots?}`、`AutoMilestone.acceptance?`。
- 检查：`AutoCheck.reporter?: "json" | "assertions"`、`minAsserts?: number`；`AutoCheckFailureReason` 追加 `"assertions_failed"`；`AutoCheckResult.{checkClass?, basis?}`（宿主派生可选）。
- 审阅：`AutoIterationView.anchors?: AutoReviewAnchor[]`；`AutoReviewAnchor = { concernIndex, raw, resolved, kind?, target?, excerptSha256? }`；`AutoAuditResult.suggestedChecks?: { desc; rationale }[]`；保留既有字段；`skipped?` 标记。
- 交付：`AutoDeliveryArtifact`、`AutoDeliveryStatus`、`AutoDeliveryRisk`、`AutoDeliveryRiskProfile`、`AutoDeliveryPolicy`、`AutoDeliveryRecord`（API 返回摘要+caveats+risk+assurance）、`AutoVerificationRecord`、`AutoDeliveryManifest`；`AutoRun.{phase?, delivery?}`、`AutoReport` 的 assurance/delivery/acceptanceMatrix/residualRisks/caveats；`AutoSettings.deliveryPolicy?`、`autoApply` 等既有。
- `AutoPauseReason` 追加 `"delivery_blocked"`。

### 5.2 HTTP API 增量

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/auto/runs/:id/delivery` | 最新交付记录（artifact 摘要/assurance/risk/caveats/验收矩阵/verification 摘要/apply 指引） |
| `GET /api/auto/runs/:id/manifest` | manifest JSON 下载（`Content-Disposition: attachment` 或 JSON body） |
| `POST /api/auto/runs/:id/apply` | 首期 git 事务应用；服务端复核 delivery 状态/风险/窗口/journ/漂移；不满足 409/400 带 machine-readable code（`not_verified`/`workspace_drift`/`manual_apply_required`/`apply_in_progress`/`risk_policy` 等） |
| `POST /api/auto/runs/:id/undo-apply` | 仅当 workspace 仍匹配；否则 409 + 冲突状态/文件清单 |
| `POST /api/auto/runs/:id/outcomes` | 首期只记 `auto_events`（`defect_marked`/`ci_failed`/`note`） |
| 既有 `/api/auto/runs*`、`/api/auto/goal-suggestion` | 保持；`confirm`/`charter` 校验扩展 bundle/requirements/pipeline；`getDetail` 带 delivery/anchors |

后置（Phase 3/4）：`/api/auto/layers`、`/api/auto/templates*`、`/api/auto/stats`（Phase 0 收口时从 WIP 移除/禁用已挂的模板路由）。

### 5.3 UI（首期）

- 新建任务：固定 pipeline 说明 + 可选跳过审阅/终审（带风险提示）；模型/参考文档/目标建议沿用 v1。
- 章程确认页：需求列表、每阶段验收项（requirementRefs/checks/reviewOnly）、检查强度初判（强/弱）、acceptanceFiles 清单（路径/kind/字节/新增或覆盖）、预计闭包文件数、lint warnings（全是弱检查/reviewOnly 占比/未引用文件）、预算、skip 状态、生效交付策略摘要（`autoApply` 关闭/阈值/是否要求容器）。确认按钮 + 编辑章程 JSON 入口（沿用）。
- 运行详情：顶部保障条（assurance、风险等级、deliveryId/resultTree 短哈希、沙箱模式、应用状态）；时间线/迭代卡沿用 v1 + 审阅锚点列表（文本 + resolved 徽标 + excerpt 摘要；点击定位后置）；交付卡：验收矩阵（需求/验收项/检查/分类/baseline/最新/证据）、clean-room 验证记录、残余风险/caveats、反证/weak 接受、跳过审阅提示、manifest 下载按钮、复验命令/人工应用指引（非 git）、应用/撤销按钮与门禁原因（不可用时显示为什么：未验证/高风险不允许自动/需容器/漂移/有 journal）；应用确认弹窗展示 risk reasons、assurance、caveats、clean-room 摘要、沙箱模式与将要执行的分支操作。
- 设置 → 自动任务：增加交付策略字段（`autoApplyMaxRisk`、`requireContainerForAutoApply`、`stabilityRuns`、`mutationProofMode`、`protectedPaths` 文本列表），沙箱模式状态展示（容器可用性）；其余 v1 现有项保留（默认模型/预算/超时/自动确认等）。
- 阶段暂停问题卡沿用现有 `QuestionCard`；新增 meta kind：`closure_violation`、`delivery_blocked`、`flaky_unconfirmed`、`weak_criterion`（可复用 `mutation_weak`）。

### 5.4 服务端模块（首期；在现有 `modules/auto/` 上收敛）

```text
pure/
  acceptance.ts     # 需求/验收项/文件校验、lint、检查强度分类、闭包规则纯函数、assurance 规则
  delivery-risk.ts  # assessDeliveryRisk + 默认策略/归一化
  manifest.ts       # canonical JSON、分节哈希、verifyDeliveryManifest
  evidence.ts       # 锚点格式/目标解析纯部分
  layers.ts         # 收敛为固定 pipeline 编译/槽位元数据；移除/停用 panel/adaptive/fallback/templates 首期出口
  risk.ts           # 保留审阅风险画像（固定 pipeline 可仅用于 trace/未来）；不被 adaptive 使用
io/
  acceptance.ts     # bundle 落库/冻结闭包快照/blob、物化叠加、tamper 检测
  clean-room.ts     # 工件物化、clean room 构建、依赖 provider 调用、verification 记录
  deps.ts           # 只读依赖缓存（Node）
  delivery.ts       # artifact 构建、delivery 状态机、manifest 落库
  evidence.ts       # 锚点 IO 解析
  checks.ts         # 临时检查副本、沙箱执行、结构化解析（含 assertions）、缓存键
  sandbox.ts        # AutoSandbox + local-restricted（+ container 接口，Phase 2 实现）
  apply.ts          # git 事务应用/journal/恢复/undo、非 git 指引
  events.ts         # auto_events 追加
  loop.ts / layer-runtime.ts  # 固定 pipeline + S3-S10 阶段钩子（原 WIP 的多节点算子/模板/自适应路径 Phase 0 收口移除）
  shadow.ts         # v1 + result tree 导出/物化支持
store.ts / service.ts / routes.ts / tools-plugin.ts / index.ts
```

Phase 0 收口：删除/停用 WIP 中不属于首期的模板 CRUD 路由、`panel/adaptive/fallback` 校验通过路径、templates/pipeline 自适应相关代码与类型出口；保留可复用的 `core/operators` 简化（如直接保留单 model 调用）或合并进 `layer-runtime`；确保全量测试绿后再开始 Phase 1。

## 6. 备选方案与取舍

| 方案 | 取舍原因 |
| --- | --- |
| 多模型会审/汇总/自适应/模板 + 可信交付一起做 | 变量过多、阻塞可信链；意见产出不决定绿灯；后置到 Phase 3/4 |
| 执行者写验收测试、通过后再冻结（v1） | 出题人=答题人；必须先由规划/宿主产出 bundle 并在确认时冻结 |
| 只冻结命令里出现的文件 | helper/setup/fixture/config 逃逸；改为 bundle + `verificationInputs` + 静态闭包 + 未知保守拒绝 |
| 只校验冻结文件哈希、不回写内容 | 被改后检查会跑在被改文件上；改为宿主保存内容并在临时检查副本/clean room 还原叠加 |
| 在真实工作区应用后再验证 | 验的不是交付物；改为先工件 + clean room 后事务应用 |
| 只做 marker/successMarker 验收 | 易被脚本永真/空跑欺骗；新增 `assertions` 结构化协议让非测试框架任务也有强证据 |
| 用核心仓库 node_modules junction 作为 clean room 依赖 | 可写共享、非只读、受影子状态影响；改为 lockfile key 的只读依赖缓存物化（首期 Node 生态） |
| `local-restricted` 也允许 `verified` / 自动应用 | 非强隔离，不诚实；local 最高 `verified_with_caveats`，自动应用要求 container |
| 非 git 也首期事务应用 | 增加 journal/rename/备份恢复复杂度；首期只出 patch/file_bundle + 人工指引，Phase 4 再做 |
| 完整哈希链 + 签名 + 导出证明 | 首期 append-only 事件 + manifest 分节/根哈希足够防意外/局部修改；签名后置 |
| 全量变异反证每个检查 | 成本高；首期抽样 + high/critical 必做，未抽样不虚标 caveat，weak 接受进事件 |
| `done` 直接等于可应用/已验证 | 用 assurance 独立计算并展示；`done` 仅循环结束（且有 verified/with_caveats delivery） |
| 新顶层状态机（preparing/verifying/applying） | 牵动 v1 暂停/恢复/取消；用 `run.phase` + `delivery.status` 子状态表达 |

## 7. 风险与边界情况

| 场景 | 处理 |
| --- | --- |
| 执行者改/删验收 bundle 路径或冻结闭包文件 | 临时检查副本用宿主快照覆盖还原；影子原树检出 tamper → 暂停问题卡（还原/人接受刷新/停止），人接受写事件；不静默放行 |
| 测试入口新 import 未在 bundle/冻结闭包内的 helper/fixture/测试配置 | 静态闭包校验判 `closure_violation`（问题卡列出文件与引用）；动态读取由 `verificationInputs` 目录声明与 clean room 抵消；局限写进威胁模型 |
| `verificationInputs` 目录下新增文件 | `closure_violation`（非 bundle）；人可批准更新输入或让执行者移除 |
| 生产目录之外未知路径被引用 | 保守 `closure_violation`；提示加入 `verificationInputs`/`productionRoots`/`checkFiles` 并重新确认 |
| 闭包展开过大（>300 文件或 >20MB） | 确认校验错误，要求收窄；不冻结海量目录 |
| 执行者新写自己的测试文件（不在 bundle/verificationInputs） | 视为被测/未信任文件，不支撑验收；若被可信测试引用 → 违反闭包；`vitest run` 全局命令会执行它（在沙箱/临时副本），不影响可信测试通过判定 |
| baseline 红/绿异常、旧章程无追踪 | 分类按表；旧章程标 `acceptanceTracking: "missing"`，assurance 最高 `verified_with_caveats`；需求未覆盖/仅弱检查在报告中列 `unverified` |
| 检查输出 marker/expect 或自定义脚本 | 归 `weak-static`，不单独支撑 verified；自定义脚本按 `assertions` 协议输出结构化结果才可成为强证据 |
| flaky 检查 | 重复不一致 → `flaky-unconfirmed`，不生成 verified（问题卡列出检查/输出哈希）；编辑章程/继续迭代后新 delivery |
| 依赖缓存准备失败/不支持生态/容器不可用 | `environment_blocked` + 明确原因和所需准备；不跳过；不应用 |
| clean room 通过但真实工作区冒烟失败 | 按 journal 自动回滚并报环境漂移；不视为已验证交付落地 |
| apply 中途崩溃/半切换 | 启动恢复按 journal 补记/回滚；恢复事件入日志/UI；恢复失败人工处理 |
| 用户应用后继续改文件再撤销 | 检测 HEAD/分支/工作树不匹配 → 409 冲突列表/反向补丁；不覆盖用户改动 |
| 应用前真实工作区漂移（用户改了交付路径、HEAD 变） | 拒绝 `workspace_drift`，不合并/不猜测 |
| 审阅锚点无效/编造（文件不存在、行越界、check 不存在、diff 无此路径、session 不存在） | 视为输出 invalid 重试（反馈具体锚点）；仍失败降级 `needs_human`（session 证据），不进入 verified |
| 审阅 needs_human / not_met 达上限 / 跳过审阅 | 沿用 v1 问题卡流程；needs_human 未决不放行门禁；skip 记录 caveat 且高/极高风险不满足门禁 |
| 风险为 high/critical 但执行者/审阅要求 skip 或反证 too_weak | 门禁不满足：不 `verified`/不可自动应用；问题卡让人选择继续迭代/编辑章程/停止；人接受 weak 仅 `verified_with_caveats` 且人工确认 |
| 自动应用开启但策略要求容器且容器不可用 | 不自动应用，保持 `awaiting_apply` 并展示原因（或 `environment_blocked` 时不生成 verified）；不静默降级 |
| 模板/模型/用户输入试图跳过门禁 | 门禁与 assurance 由宿主纯函数计算，不接受模型/层/模板覆盖；跳过只能显式配置并记 caveat/门禁失败 |
| 凭据/秘密 | 检查 env 白名单；模型可读路径限制/敏感路径排除（`.env*`、`*.pem`、`id_rsa*`、`.git/config`? credential helper 不在工具 env）；local 模式不承诺强隔离并写 caveat；container 不挂载宿主秘密；模型输出/证据中不记录 env 值 |
| 提示注入（README/文件/diff/测试输出） | 所有模型内容不可信；验收/权限/门禁由宿主强制；模型只能建议检查；检查/命令在沙箱副本执行；deny 表继续生效；无网限制（container 强） |
| 旧数据/旧 v1 运行 | 缺列按默认读；旧 delivery 无记录显示「v1 无交付清单」；旧运行 apply/undo 沿用 v1 行为（仅新运行走新门禁）；schema 迁移仅加表/列，不删旧列 |
| 并发 apply/undo、多窗口 | 工作区/运行事务锁 + journal 状态；并发请求 409 `apply_in_progress` |
| 磁盘满/临时目录残留 | 临时 workcell 用后清理并容错；工件/manifest 写失败不改真实工作区；apply 前检查 stage/journal 可写 |

## 8. 验证计划

- **纯函数单测**：验收 schema 校验/lint（requirements 覆盖、reviewOnly/checks 互斥、bundle 路径/大小、verificationInputs 展开上限）；检查分类表（json/assertions/marker/expect × baseline 红绿 × 稳定性）；闭包规则表（trusted/生产根/测试基础设施/未知路径/别名/动态局限）；`assessDeliveryRisk` 路径/类别/阈值表；`computeAssurance` 全分支（verified/with_caveats/not_verified/environment_blocked；skip/弱证据/缺口/接受弱判据/local-restricted）；`canAutoApply` 门禁组合表；manifest canonical 序列化/分节哈希/根哈希/篡改检测；锚点格式与解析纯部分；事件 append-only 摘要。
- **集成测试（真实临时目录/影子/检查命令，脚本化假会话）**：
  - bundle 叠加：执行者改测试/改 helper → 检查副本仍跑 bundle/冻结版本 + tamper/closure 问题卡；`verificationInputs` 新增文件 → closure_violation；缺 helper/fixture → closure_violation；
  - baseline 分类与缓存键区分（subjectTree/bundle/closure/sandbox/env/command 任一变化不复用）；
  - 结构化 `assertions` 脚本检查（通过/断言失败/解析失败/无输出/数量不足）；`json` 与弱检查；
  - 终局稳定性（2 次一致通过/一次失败/不一致 flaky）、抽样反证（proven/too_weak/dirty）、weak 接受事件；
  - clean room：git/非 git 夹具；仅 resultTree + bundle + 只读依赖缓存（禁止影子 node_modules）；通过/失败/环境阻塞（缺缓存、无 lockfile、不支持生态）；失败后真实工作区零改动；证据绑定 resultTree；
  - git apply：准备/切换各阶段模拟崩溃与 `init` 恢复；冒烟失败回滚；漂移拒绝；自动应用门禁各组合；undo 正常/用户已改拒绝/重复 apply 幂等/409；journal 未完成时并发/丢弃阻拦；
  - 非 git：apply 返回人工指引且真实工作区未改；delivery 验证仍可用；
  - 旧 v1 测试（`loop.test.ts`、`pure/auto-pure.test.ts` 等）在 Phase 0/1 全部保持通过；`run.default` 无新字段行为等价；
  - 沙箱 `local-restricted`：env 白名单/cwd 限定/超时进程树清理/敏感路径；container Phase 2 用假驱动或真实 docker 条件测试（无网、只读挂载、资源上限、容器不可用→environment_blocked）。
- **构建**：`npm run typecheck`、`npm test`、`npm run build`。
- **真实模型 / ACP 端到端**（隔离 `--data-dir` + `.tmp` 工作区，测完清理）：小目标（含 requirements/acceptanceFiles/verificationInputs）→ 确认页 → 迭代 → 审阅锚点解析（正常/无效重试）→ 终局 → 工件 → clean room（local-restricted 得 verified_with_caveats；有容器时 container 得 verified）→ 人工应用/冒烟/撤销；刻意破坏 bundle/未覆盖需求/weak 检查/flaky 分别验证拦截与报告；检查 `data/` 未变、清理临时目录/运行记录。
- **浏览器走查**：确认页验收/清单/警告/弱检查提示；运行顶栏 assurance/风险/交付条；验收矩阵/残余风险/应用门禁与弹窗（不可用原因）；非 git 指引；manifest 下载；撤销冲突提示；旧任务展示不变、控制台无报错。
- **文档同步**：根 `README.md` 自动任务节、`docs/project-outline.md`、`docs/design-philosophy.md`（新增可信交付原则与模块位置）；实现后补 §11。

## 9. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **Phase 0 收口** | 把当前 WIP 中间代码按本文收口：固定 pipeline 校验（只允许 model/host/skip；移除/停用 panel/adaptive/fallback/templates 首期出口与模板路由）；修复 typecheck（`layer-runtime.ts` policy 类型、`loop.ts` 缺失导入等）；既有 `typecheck` + 全量 `vitest` 绿并冻结首期接口 | `tsc --noEmit` 通过；`npm test` 全绿；`npm run build` 成功；旧行为等价 |
| **Phase 1 可信交付最小闭环** | 验收 schema/协议/确认页展示/校验与 bundle 快照、冻结闭包/blob、`DependencyProvider`（Node 只读缓存）+ `local-restricted` 沙箱、临时检查副本/bundle 叠加/tamper/closure、`assertions` 检查与分类、锚点解析、终局稳定性+抽样反证、不可变 delivery 工件、clean room（local-restricted）、assurance/caveats、manifest/`auto_deliveries`/`auto_verifications`/`auto_events`、报告/顶栏保障条/验收矩阵/应用门禁 UI、git 事务应用/journal/恢复/撤销/冒烟回滚、非 git 人工指引；自动应用保持默认关且 local-restricted 下不可用 | 六条不变量集成测试通过（§10）；`typecheck`/`test`/`build` 绿；真实模型端到端（local-restricted → verified_with_caveats → 人工应用/撤销）通过；浏览器走查通过 |
| **Phase 2 容器与自动应用门禁** | `container` 沙箱驱动（docker/podman）、只读依赖缓存容器物化、envFingerprint/容器镜像 digest、`requireContainerForAutoApply` 生效、自动应用在策略允许且 verified 时可用（默认仍 `autoApply=false`）；自动应用失败/恢复事件 | 容器可用时端到端 verified；容器缺失→`environment_blocked`/门禁关闭；`canAutoApply` 测试；真实模型/容器演练清理 |
| **Phase 3 层增强** | 多模型 `panel`/`combine`、`adaptive`、`fallback`、跳过审阅 UI、调用树/成员异议、模板 CRUD 与 `LayerEditor`（来自目标架构文档；不影响首期不变量与门禁） | 目标架构 §5/§6 相关测试；首期六条不变量测试保持通过 |
| **Phase 4 经验与扩展** | guidance 档案、经验/统计/outcomes 校准、非 git 事务化应用与自动撤销、全量反证、事件哈希链/签名/导出协议、portfolio 研究；为这些扩展保留接口但不提前实现 | 各自设计 + 测试；首期不变量回归通过 |

## 10. 首期验收标准（六条不变量）

1. 模型改验收 bundle 或冻结闭包 → 检查判 tamper/使用宿主快照版本，不能据此通过；验收工件确认后不可写。
2. 测试 helper/fixture/配置新增或引用非 bundle/非冻结闭包 → `closure_violation`（列出文件与引用）；`verificationInputs` 明确声明的输入被冻结。
3. clean room 只从 `resultTree` + bundle + 只读依赖缓存构建，不复用影子可写 `node_modules`；依赖无法只读准备 → `environment_blocked`，不跳过、不应用。
4. `successMarker`/`expect` 弱检查不能单独得到 `verified`；只有结构化 `json`/`assertions` 且 baseline 红→交付绿并稳定通过才能支撑验收。
5. 真实工作区在 clean room 通过前零写入；应用要求 delivery verified/with_caveats + 无漂移 + 门禁满足；应用中途失败按 journal 恢复/回滚；用户改过文件后撤销被拒绝。
6. 报告/UI 明确展示 assurance、caveats、未覆盖项/`reviewOnly`、弱判据接受、跳过审阅、版本 unknown 等；`done` 与 `verified` 分开，`verified` 仅在 §4.5 全条件满足时出现。

## 11. 实施记录

### 2026-12-19：Phase 0 收口完成（首期接口冻结）

- **固定 pipeline 收口**：`core/pipeline.ts` 仅接受 `model` / `host` / `skip` 节点；`panel` / `adaptive` / `fallback` 返回带路径错误「首期固定 pipeline 未启用 ……（后置到目标架构 Phase 3）」；`draft`/`executor` 仅 `model`，`review`/`finalReview` 为 `model` 或 `skip`，`checks`/`mutation`/`report` 仅对应 host 实现；保留模型 id 字符串简写与 `focus`/`promptAppend`/`timeoutMin`。
- **协议收口**：`AutoLayerNode` 仅 `model`/`host`/`skip`；移除 `AutoPipelineTemplate`、`AutoSettings.pipeline/templates`、`AutoBriefUpdate`、`CreateAutoRunInput.templateId` 等早稿出口；保留审阅可选扩展字段（`members?/combine?/dissent?` 等）与调用记录/交付相关预留类型。
- **模板入口停用**：删除 `pure/templates.ts`；移除 `/api/auto/layers`、`/api/auto/templates*` 路由及 `AutoService.listTemplates/saveTemplate/deleteTemplate`；`createRun` 直接按固定 pipeline 校验 `CreateAutoRunInput.pipeline` 并快照到 `pipeline_json`（`template_name = "builtin:fixed"`）。
- **运行时收敛**：`pure/layers.ts` 收敛为固定槽位元数据 + 单模型/跳过提示词与输出适配（保留审阅锚点格式校验与 `suggestedChecks` 解析）；`io/layer-runtime.ts` 仅执行 `model` 尝试与 `skip`；运行中会话 `onSessionStart` 即回写 `sessionId`（修复 live snapshot 用例）。
- **早稿逻辑移除**：`pure/charter.ts`、`loop.ts`、`tools-plugin.ts` 移除 `briefUpdates`；schema v5（`auto_invocations`、`pipeline_json`/`template_name` 列）保留供首期调用记录与交付字段使用。
- **新增测试**：`pure/layers.test.ts`（7 例）覆盖固定 pipeline 缺省/合法/拒绝矩阵、`validateAutoCharter` pipeline 归一化与旧章程兼容、审阅锚点校验与规划 pipeline 快照。
- **验证结果**：`tsc -p tsconfig.json --noEmit` 通过；`vitest run` 83 个测试文件 / 465 个用例全部通过；`vite build --config apps/web/vite.config.ts` 成功（exit 0，仅既有大分块提示）。未改 `data/`。
- **未做（后续 Phase）**：需求/验收项/`acceptanceFiles` 协议与校验、bundle 快照与只读叠加、冻结闭包与 tamper/closure_violation、`assertions` 协议、检查分类、clean room、delivery/manifest/assurance、风险门禁、事务应用、首期 UI、容器沙箱等，按 §9 Phase 1/2 依次实现。

### 2026-12-19：Phase 1 可信交付后端闭环（进行中；UI 待补）

已实现（后端 / 协议 / 纯函数）：

- **验收追踪与校验**：协议新增 `AutoRequirement` / `AutoAcceptanceItem` / `AutoAcceptanceFile` 与 `AutoCharter.{requirements,acceptanceFiles,verificationInputs,productionRoots}`、`AutoMilestone.acceptance`；`pure/acceptance.ts` 实现校验（requirement 全量覆盖、check 引用存在、reviewOnly/checks 互斥、bundle 路径/大小上限 30 文件/256KB/2MB、verificationInputs 语法、productionRoots 默认值）与 lint（弱检查、reviewOnly 占比）；`validateAutoCharter` 接入并用于起草/确认/编辑/规划输出提取。`assertions` 检查协议（`APP_CHECK_RESULT {assertions,passed}`、`minAsserts`、`assertions_failed`）接入 `validateCheck` 与 `checks.ts`。
- **宿主验收 bundle 与冻结闭包**：新增 `auto_acceptance_files` / `auto_frozen` 内容 blob；确认/编辑章程时 `snapshotAcceptance` 快照 bundle + 静态 import 闭包（根级非测试文件视为生产代码，允许 `impl.mjs` 一类单文件夹具；测试基础设施/helper/配置被冻结，超 300 文件或 20MB 报错）；检查/clean room 每次都在临时副本中导出 subject tree、检测 tamper/closure_violation、用宿主快照覆盖还原可信文件（`io/acceptance.ts`、`io/authoritative.ts`）。`verificationInputs` 目录/glob 新增文件判 closure_violation。`createShadowWorkspace` 只重建 `work/` 不删除 `acceptance/`（修复快照被 prepare 清除的问题）。
- **检查分类与权威运行器**：`auto_checks_meta` 存 baseline 分类；`pure/acceptance.ts` 提供 `classifyCheckResult` / `classifyChecks` / `buildAcceptanceMatrix`；迭代/终局/clean room 检查改走 `runAuthoritativeChecks`（临时副本 + bundle/closure 叠加 + 只读依赖缓存 + 缓存键含 run/scope/check/subjectTree/bundleSha/closureSha/sandboxMode/envFingerprint/commandHash）。
- **审阅锚点宿主解析**：`pure/evidence.ts` 解析 `path:line / check:<id> / commit:<sha> / diff:<path> / session:<id> / 裸 check id`；`io/evidence.ts` 读影子文件校验存在与行号、读片段 sha256、校验 check/diff/commit/session；审阅与终审 runtime 通过 `validateExtracted` 在输出非法时带具体无效锚点重试，解析结果存 `auto_iterations.anchors_json`。
- **只读依赖缓存与沙箱边界**：`io/deps.ts`（Node 工作区：无 package.json 视为无依赖；有 package.json 需 lockfile + 真实 `node_modules` 快照到 `dataDir/auto-deps-cache/<key>`，失败返回环境阻塞原因）；`io/sandbox.ts` 记录 `local-restricted`（首期唯一实现，container 留待 Phase 2）。
- **不可变交付工件、clean room、delivery/manifest/assurance**：`io/delivery.ts` 从影子 HEAD 生成 `git_bundle`（仅真实 git 工作区）或 `file_bundle` + `patch.diff` + delivery 行；`io/clean-room.ts` 仅从 `resultTree` 导出干净树 + bundle/closure 覆盖 + 只读依赖，按 `stabilityRuns` 重复运行全部章程检查，记录 `auto_verifications` 与绑定 `resultTree` 的证据；`pure/manifest.ts` 分节 canonical JSON + 节哈希 + 根哈希 + `verifyDeliveryManifest`；`assurance` 按 §4.5 计算（首期 local-restricted 最高 `verified_with_caveats`；`verified` 需 container，故自动应用默认关闭且不可触发）；`AutoReport` 增加 delivery/assurance/acceptanceMatrix/residualRisks/caveats。
- **事务化 git 应用与撤销**：`io/delivery-apply.ts` 实现 `verify-then-ship` 前置校验（delivery 状态/风险/工作区干净且 HEAD tree == baseTree/无未完成 journal）、git bundle 导入、`commit-tree` 重建交付提交、`apply-journal.json`（prepared/applied，临时文件+rename）、`checkout -B auto/<short>`、真实工作区 done 检查冒烟失败自动回滚、启动恢复（`AutoService.init` 扫描 journal 补记/回滚）、安全 undo（HEAD/分支/工作树不匹配则 409 冲突拒绝）；非 git 首期只返回 `manual_apply_required` 与 `patch.diff/file_bundle` 人工指引（`applyRun` 写真实工作区为 0）。`autoApplyIfEnabled` 接入 `canAutoApply` 门禁；`outcomes`、`GET /delivery`、`GET /manifest` 路由与 `auto_events` append-only 事件已接入。清理影子改为只删 `work/`，保留 `delivery/` 与 `acceptance/`。
- **测试**：新增 `pure/phase1.test.ts`（12 例：验收校验/弱检查/reviewOnly/路径、assertions 校验、检查分类与验收矩阵、assurance 全分支、canAutoApply 门禁、闭包/测试基础设施/verificationInputs 模式、交付风险表、manifest 哈希与篡改、锚点解析与审阅输出校验）；更新旧 loop 测试中与新基线冲突的 3 个用例（非 git/自动应用/接续改为首期人工应用与 autoApply 门禁语义）并给慢用例加 60s 超时；`loop.test.ts` 31 例全部通过。
- **验证结果**：`tsc -p tsconfig.json --noEmit` 通过；`vitest run` 84 个测试文件 / 477 个用例全部通过；`vite build --config apps/web/vite.config.ts` 成功（exit 0）。未改 `data/`。

尚未完成（Phase 1 剩余 / Phase 2）：

- **首期 UI**：确认页验收项/bundle 清单/lint 展示、运行顶栏 assurance/风险/交付条、验收矩阵/残余风险/caveats、应用确认弹窗/人工应用指引、manifest 下载按钮、设置 → 自动任务交付策略编辑；目前通过 `run.delivery`/`report` 字段与 `/delivery` `/manifest` 等 API 已可用，界面尚未消费。
- **git 事务应用的新流程端到端测试**（现有 loop 测试覆盖到 verified 交付与手动指引；`delivery-apply` 的 apply/undo/崩溃恢复/漂移拒绝待补专门集成测试；旧 `io/apply.test.ts` 仍覆盖旧的 apply 函数，服务已改走新路径）。
- **变异反证仍沿用 v1 实现**（在影子仓库上做，未迁入临时 clean room、未按风险抽样）；`runMutationProofs` 使用旧 `runChecksOn`。
- **container 沙箱驱动、只读依赖缓存容器物化、自动应用在 verified+container 下生效**（Phase 2）。
- 旧 `apply.ts` 仍保留旧函数（供 `io/apply.test.ts` 与 legacy undo 记录），后续清理。

### 2026-12-20：放宽自动任务默认预算与超时（并修复起草失败恢复）

- **默认值调整**（`packages/protocol` `DEFAULT_AUTO_SETTINGS`、`pure/charter.ts` `DEFAULT_AUTO_BUDGET`、`pure/prompts.ts` 提示词缺省与 `io/sessions.ts` `DEFAULT_MAX_STEPS`）：每阶段迭代 8→12、总迭代 40→100、单轮执行超时 45→60 分钟、总时长 360→1440 分钟、token 预算 3,000,000→20,000,000、每阶段审计重试 2→3、章程起草超时 15→30 分钟、阶段审计超时 10→20 分钟、单条检查超时 180→300 秒；步数上限规划/审阅 40→60、执行 120→160。安全门禁 `autoConfirmCharter`/`autoApply`/`autoNextTask`/`autoPush`/`cleanupAfterApply` 仍默认关闭。
- **同步**：`AutoRunsView` 单轮超时缺省显示 60 分钟、README 默认单轮超时改为 60 分钟；现有 `data/` 的 `settings.auto` 数值同步为上述默认（通过 `PATCH /api/settings`）。
- **起草失败修复**：`io/layer-runtime.ts` 在会话超时/失败时从最后一条 assistant 消息抢救已输出的合法 JSON；`io/loop.ts` 对规划/审阅会话不再注入 timeout steer 提示、重试反馈包含任意失败原因、已失败无章程任务恢复时回到 `drafting`，并允许人工重试获得全新一对起草尝试（`run_resumed` 事件）；`service.ts` 记录 `run_resumed`；`pure/prompts.ts` 强化 `cmd`+`reporter` 规则与聚焦探索提示。
- **目标建议超时**：`AutoService.suggestGoal` 不再写死 180 秒，改用 `settings.auto.draftTimeoutMin`（当前默认 30 分钟）；超时但会话里已有合法目标 JSON 时直接抢救采用；`buildGoalSuggestPrompt` 建议 ≤12 次只读调用尽早输出；`AutoPanel` 说明同步。
- **失败原因可读化**：`infra/errors.ts` 新增 `describeError`（保留原始 message，补充未在文本中的 error code、`cause` 链与 `AggregateError.errors`，绝不返回 `[object Object]`）；`http/handle.ts` 与 `http/app.ts` 统一使用（Zod 校验显示字段路径，JSON 解析错误显示解析器原因），各服务/驱动（auto、chat、magpie、workspaces、attachments、subagents、mcp、terminal、bgtasks、schedules、links、import 等）的 catch 改用 `describeError`；前端 `api.ts` 的错误文本带 `code/HTTP status` 且展开 cause、非 JSON 响应保留响应片段，ACP 错误文本同样展开 cause；剪贴板、OCR、图片标注、设置预览复制等原本吞掉或写死「失败」的路径展示具体原因；auto 章节失败/ACP 会话错误补充超时分钟数或原因。
- **productionRoots 规范化幂等性**：修复 `normalizeProductionRoot` 拒绝自身产出尾斜杠（如 `server/universal/`）导致新任务起草通过却在确认时报「章程不合格」的 bug；`validateAutoCharter` 增加规范化后复验，任何非幂等规范化会在起草阶段被拒并触发规划模型返工；`phase1.test.ts` 增加回归用例。
- **执行/审核衔接与宿主 PATH**：`infra/node-path.ts` 在服务启动时把当前 Node 安装目录（`dirname(process.execPath)`，fnm 等场景常不在 shell PATH 里）前置进 `process.env.PATH`，宿主检查命令、执行者 shell 都能找到 `node/npm/npx`；检查失败摘要（exit 非 0 且无结构化输出）补充 stderr/stdout 首行（如 `node: command not found`）方便定位；最新未通过审计（`not_met` 或人工选择继续的 `needs_human`）的意见会持续提供给本阶段后续所有执行轮次（不再只给紧接的一轮）；阶段审计/终局审计的提示词新增「人工对问题的回答」「人工给执行者的补充留言」以及交接单的 nextSteps/openQuestions，避免审核者不知道人工已拍板的豁免而误判。
- **通用环境继承**：新增统一环境组件 `infra/exec-env.ts`（`execEnv({ overrides, strip, extraPath, ci })` + `applyGlobalExecEnv()`）：以 App 进程收到的完整全局 `process.env` 为唯一来源，仅在本地显式叠加/剔除（如检查命令 `CI=1`、MCP 服务器 env 覆盖、终端 TERM/HOME、ACP 内部 `ACP_GATEWAY_*` 控制变量），不做按语言白名单或凭据过滤；`buildCheckEnv`、终端、后台任务、MCP、magpie 与启动 PATH 补齐均改走该组件，执行者 bash/ACP 等继承 `process.env` 的入口自然一致；未来可在组件中统一接入全局额外环境变量/PATH。注意：操作系统全局环境变量变更仍需重启 App 进程后生效。
- **自动任务提示音与系统通知**：`auto:changed` WS 事件附带 `status/pauseReason/error/goal/applyStatus` 快照；前端 `features/auto/auto-alerts.ts` 将生命周期映射到对话同款 `SoundEventId`（待确认/需回答/预算或停滞暂停 → `question`、失败/自动应用失败 → `error`、停止/取消/用户暂停 → `aborted`、完成 → `turnEnd`）；`App.tsx` 全局监听（自动任务面板关闭时也生效），启动时先读取现有任务状态作基线避免刷新误响，按状态变更去重；`notifyEvent` 支持传入自动任务专用标题/正文，设置页「声音与通知」沿用同一组开关/音量/预设并更新说明文案。
- **git bundle 交付工件修复**：修复 `createDeliveryArtifact` 用原始 OID 范围 `baseCommit..resultCommit` 调 `git bundle create` 在 Git for Windows 2.56 下报 `fatal: Refusing to create empty bundle`（即使区间实际有提交，`rev-list` 有 2 个提交；改用 `HEAD --not baseline` 输出 5KB 有效 bundle）；同时把基线提交对象写入工件 `base.commit`，`applyVerifiedDelivery` 在 `git fetch` 前用 `git hash-object -w -t commit` 导入真实仓库（真实工作区可能树相同但提交对象哈希不同，否则薄 bundle 报缺少 prerequisite）；新增 `delivery-bundle.test.ts` 覆盖真实临时 git 仓库的工件生成、bundle verify 与事务应用。
- **交付/审核设计审计补充修复**：clean room 检查默认超时改为读取 `Settings → 自动任务` 的 `checkTimeoutSec`（此前硬编码 180s，忽略用户设置）；交付 manifest 的 bundle/closure 哈希改用 `canonicalJson` 与权威验收状态一致（此前用 `JSON.stringify` 导致两处摘要可能不一致）；`isGitWorkspace` 要求工作区自身是 git 根目录（子目录不再误走 `git_bundle` 后在应用时被 `not_git_root` 拒绝）；无改动任务与 bundle 生成失败时回退为 `file_bundle`（无改动给出“无需应用”说明）而不再卡在 empty bundle；`changedFiles[].sha256` 改为按文件字节哈希，避免二进制文件被 UTF-8 解码破坏；`answerQuestion` 应用 `checkChange` 后同步刷新 `snapshotAcceptance` 冻结闭包，避免新引用的验收文件未被冻结。
- **运行中阶段可见性**：`AutoRunsView` 顶栏状态标签显示 `运行中 · <当前子阶段>`（准备/阶段迭代/最终验收与反证/生成交付工件/clean room 隔离复验），底部 dock 新增运行中状态条说明当前正在做什么（clean room 期间此前没有新迭代行，只显示「运行中」导致用户不知道在跑什么），并在有活跃迭代时显示轮次/角色。
- **脏工作区交付应用与冒烟验证修复**：`applyVerifiedDelivery` 不再要求真实工作区必须干净且 `HEAD^{tree} === baseTree` 才能应用——仅在干净且树完全一致时走 `git_branch` 快进分支；否则改走 `files` 文件叠加（仅在交付触及路径仍匹配影子基线时执行，逐文件备份 + `apply-journal.json` 的 `mode:"files"` 事务、写入后跑 done 冒烟、失败自动恢复、崩溃启动恢复、撤销前校验交付文件未被再改），保留工作区原有未提交改动与未跟踪文件且不擅自提交；真实工作区存在交付路径漂移时仍以 `workspace_drift` 明确列出路径拒绝。修复应用后冒烟检查未临时叠加宿主验收 bundle/冻结闭包（如 `scripts/acceptance/*.mjs` 本就不在真实工作区）导致所有任务冒烟失败回滚的问题：冒烟期间临时写入可信验收文件并在结束后恢复/清理（含空目录）。`applyRun` 现在会把应用拒绝原因持久化到 `run.apply.status="failed"` 并显示在 UI 底部，而不是只弹一次 toast；新增 `delivery-bundle.test.ts` 覆盖脏工作区叠加/撤销、漂移拒绝、冒烟失败回滚、撤销冲突与可信验收文件临时叠加。
