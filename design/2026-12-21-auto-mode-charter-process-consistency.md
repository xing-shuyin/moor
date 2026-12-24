# 自动任务「章程 × 流程」一致性复盘与结构升级方案

- 日期：2026-12-21
- 状态：草案（分析 + 升级方案；未改代码）
- 涉及层：protocol / server / web / docs
- 数据范围：`data/app.db` 中全部 8 次自动运行（2026-12-17 ~ 2026-12-21）、32 张问题卡、117 次迭代，以及 `apps/server/src/modules/auto/` 当前实现
- 关联：`design/2026-12-17-auto-mode.md`（v1）、`design/2026-12-19-auto-mode-baseline-v1.md`（可信交付基线）、`design/2026-12-19-auto-mode-v2.md`（目标架构）

## 0. 结论（TL;DR）

**为什么「章程」和「流程」结合在一起会自相矛盾？**

因为当前的一份「章程」同时承担了五种性质完全不同的东西，而流程的每个环节只按自己的需要去解释其中一部分：

1. **对人类的合同**：目标、约束（执行者提示词用）；
2. **计划**：阶段 `brief` 自然语言（执行者、审计者提示词用）；
3. **考卷**：`checks` / `acceptance` / `acceptanceFiles`（宿主检查、clean room、变异反证用）；
4. **冻结状态**：确认时拍下的 `auto_frozen` / bundle 哈希（tamper 检测用）；
5. **流程配置**：`pipeline` / `review` / `budget`（`loop.ts` 与层运行时用）。

再加上第六种不在章程里的东西：**人的回答/留言/授权**（只存在 `auto_questions`、handover 和提示词片段里）。

声明式的章程（什么算完成）与命令式的流程（谁在什么时候做什么）之间，**缺少一个类型化的编译/一致性校验层**，也**缺少把运行时决定写回章程的单一状态源**。于是每加一道门（冻结、审计、变异反证、clean room、层编排、链式接续），就多一种对章程的解释；解释之间冲突时，系统没有能力在起草/确认阶段发现，也没有能力在运行时自动裁决，只能**在运行时弹问题卡让人来当冲突解决器**。

最近 8 次运行的数据完全印证了这一点：

- 8 次运行、117 次迭代（执行 70 / 审计 37 / 起草 10），共 **32 张问题卡**，其中 **26 张阻塞**（宿主生成 20 张全部阻塞；执行者主动提问 12 张，6 张阻塞），累计问题等待墙钟时间 19.3 小时（含夜间无人时段）。
- 最近的拆解链 `4ba4e119 → ce3f9cd → 4100354`（自动接续、自动确认章程）三连跑共 13 张问题卡（12 张阻塞），几乎全部来自同一类结构冲突：**任务要求修改被宿主冻结的棘轮/守卫测试，而冻结机制又禁止修改它**。
- 很多问题不是"模型不会做"，而是**题目本身无解**（冻结测试断言"常量必须等于实测值"，但任务就是让实测值变小）、**检查本身不可达**（先提交再跑 `vitest --changed` 必然 0 用例）、**环境根本没准备好**（检查环境 PATH 里没有 node/npx，11 条检查全部 exit 127 仍自动确认开跑）、**流程语义与检查类型不匹配**（对 lint/typecheck/build/文档 grep 做变异反证，必然 too_weak 后问人）。

一句话：**现在的自动任务不是"全自动执行"，而是"把设计期没解决的矛盾推迟到运行期，用阻塞问题卡向人收费"。** 要真正全自动，必须把矛盾消灭在章程编译期，把确定性冲突交给宿主自愈，把人的决定降为少量、类型化、可回放的策略修订。

---

## 1. 最近全部自动化的真实盘点

### 1.1 运行总表

| # | run | 时间（UTC） | 目标 | 状态 | 迭代（执/审/草） | 问题卡（阻塞） | 关键现象 |
|---|---|---|---|---|---|---|---|
| 1 | `auto_ead0ff32b37f` | 12-17 16:34 → 12-18 06:59 | universal-session 拆分 Phase 2 | done | 21（12/8/1） | 3（3） | 基线 C1/C2/C8/C9 exit 127（缺 node/npm）；vitest JSON 写到文件导致 C1 失败，执行者被迫改 `vitest.config.ts`；M3 审计两次 not_met 在自然语言验收"单方法 ≤120 行"；`mutation_weak` C8（文档 grep）；`review:"ask"` 里程碑确认 |
| 2 | `auto_b6baada1f62b` | 12-18 09:14 → 17:49 | pi-web-ui 待办 PR/issue | done | 32（25/6/1） | 13（8） | C3 `npm run format:check` 被命令筛选误拒 7 轮；随后因基线 397 个 CRLF 文件恒红；`--changed` 在"先提交后检查"下结构性 0 用例；"全仓格式化"授权只在 handover 自述里 → 审计 needs_human；`mutation_weak` C4/C5 |
| 3 | `auto_de2dd8b832ab` | 12-19 10:56 | universal-session 拆分 | awaiting_confirm | 2（0/0/2） | 0 | 起草 #0「章程必须是 JSON 对象」失败，#1 成功 |
| 4 | `auto_73c20641ad69` | 12-19 15:56 → 16:20 | universal-session 3000→2500 | failed | 2（0/0/2） | 0 | 起草 #0 非法 JSON、#1 超时 → `failed`「内部错误：章程缺失」；单次起草输入 110 万+ tokens |
| 5 | `auto_e2792eb26b10` | 12-19 17:56 → 12-20 05:07 | snapshot-emitter 抽取 | done | 14（7/6/1） | 3（3） | 基线 11 条检查全部 exit 127（fnm 的 node/npx 不在检查环境 PATH），自动确认后白跑 3 轮；`git bundle` 空包失败 → delivery_blocked；应用后冒烟失败回滚，之后再次应用成功 |
| 6 | `auto_4ba4e119bab3` | 12-20 08:48 → 14:55 | plugins.ts 拆解 | done | 23（13/9/1） | 2（1） | C7（数值阈值写在命令 flag 里）连续 5 轮 7/9→8/9；执行者非阻塞提问阈值语义；审计 #15 not_met（公开方法返回类型被收窄，属合理发现）；审计 #13 因 token 预算失败后继续；交付带大量「验收项 unverified」caveat；`mutation_weak` C2 |
| 7 | `auto_ce3f9cd40f07` | 12-20 14:56 → 12-21 02:56 | 接续 plugins.ts 拆解 | done | 13（7/5/1） | 9（9） | 冻结的 `plugin-split.test.ts` 被任务要求修改 → 3 次执行者提问（冻结/解冻/刷新）+ 2 次 tamper 提问（其中两次 15 秒内重复）；2 个执行迭代直接因 tamper 失败；`mutation_dirty` 同一问题连问 4 次（答"继续"无效果） |
| 8 | `auto_4100354bc7d7` | 12-21 02:57 → 运行中 | 接续 plugins.ts 拆解 | running | 10（6/3/1） | 2（2） | 链式目标出现「接续「接续「…」…无：当前阶段验收全部达成…再调低棘轮常量」；M2 再次要求改冻结的棘轮测试 → 2 个执行迭代 tamper 失败、2 次 tamper 提问；M2 已完成、M3 进行中 |

### 1.2 问题卡分布

| 来源 / 类型 | 数量 | 阻塞 | 说明 |
|---|---:|---:|---|
| 执行者 `raise_question`（`meta.kind` 为空） | 12 | 6 | 6 张非阻塞也仍需要人看/答；答案多数只是文本建议，未写回状态 |
| `stagnant` 连续无改善 | 5 | 5 | 4 次在 b6baada（C3 被拒/基线红、C2 `--changed` 恒 0），1 次在 e2792eb（PATH 缺 node） |
| `tamper` 冻结文件被改 | 4 | 4 | ce3f9cd 2 次 + 4100354 2 次；另有 2 次执行迭代直接因 tamper 失败（未计入问题卡） |
| `mutation_dirty` 反证工作区不干净 | 4 | 4 | 全部在 ce3f9cd 同一迭代，同一指纹重复 4 次 |
| `mutation_weak` 反证 too_weak | 3 | 3 | C8（文档 grep）、C4/C5（lint/协议检查/构建）、C2（既有守卫测试）；人每次都只能"接受" |
| `audit_exhausted` 审计次数耗尽 | 1 | 1 | ead0ff M3：机械检查全绿，审计两次按 brief 自然语言判 not_met |
| `audit_needs_human` 审计要人裁决 | 1 | 1 | b6baada M1：只读阶段被改 + 授权只在交接单自述 |
| `confirm_milestone` 阶段确认 | 1 | 1 | ead0ff M4 `review:"ask"` |
| `delivery_blocked` 交付工件/复验阻塞 | 1 | 1 | e2792eb `git bundle` 空包 |

**要点**：20 张宿主生成的问题卡全部是确定性的、可自动判定/自愈的冲突，没有一张真正需要人做价值判断；12 张执行者提问中，多数也是在问"章程和流程打架时听谁的"。真正值得人拍板的只有：高风险变更授权、基线豁免策略、接受弱判据进入报告、需要产品取舍的新需求。

### 1.3 最近三连跑的放大效应

```
4ba4e119 (plugins.ts 拆解)  done
   └─ 应用后 autoNextTask=true → 立刻创建 ce3f9cd（目标=接续 + 上轮 nextSteps）
        └─ autoConfirmCharter=true → 起草后直接确认开跑，没有人看章程
             └─ 同一冻结棘轮矛盾 → 9 张阻塞问题卡
                  └─ 应用后又自动创建 4100354（目标里嵌套「接续「接续「…」」+ "无：…"）
                       └─ 再次要求改冻结棘轮 → tamper 循环
```

`autoConfirmCharter`、`autoNextTask` 都是开启状态（`app_settings` 中均为 `true`），所以**设计期本应拦住章程矛盾的那道人工确认被跳过**，而运行期又没有自动裁决能力，结果就是"全自动"变成"随时弹问题"。

---

## 2. 为什么会自相矛盾：结构性根因

### 2.1 根因一：一个章程五种身份，消费者各取所需

| 章程字段 | 谁在读 | 被当成什么 | 冲突点 |
|---|---|---|---|
| `goal` / `constraints` | 执行者、审计者提示词 | 自然语言合同 | 审计者据此判"越界"，但执行者只看到文字；授权/豁免不在其中 |
| `milestones[].brief` | 执行者、审计者提示词 | 自然语言计划 + 完成标准 | **审计者可以按 brief 否决机械检查全绿的阶段**，执行者无法从检查知道何时算完 |
| `checks` / `acceptance` / `acceptanceFiles` | 宿主检查、clean room、变异反证、报告 | 可机械判定的考卷 | 规划者会把"需要被修改的仓库测试/棘轮"写进考卷；`extractCommandFiles` 只要在命令里看到 `*.test.*` 就冻结它 |
| `auto_frozen` / `auto_acceptance_files`（确认快照） | tamper/closure 检测、检查前叠加 | 冻结状态 | 与任务目标（改棘轮测试、改守卫、加测试）直接冲突；人接受 tamper 只改单文件哈希，不回写目标/验收项 |
| `pipeline` / `review` / `budget` | `loop.ts`、`io/layer-runtime.ts` | 流程配置 | `charter.pipeline` 只决定每个槽位用哪个节点（model/skip），真正的门禁顺序仍硬编码在 `loop.ts`；存在 `charter.pipeline`、`run.pipelineJson`、设置默认、`loop.ts` 四套来源 |
| 人的回答/留言（不在章程里） | 提示词片段、少量 `checkChange` | 运行时事件 | 审计者明确说"handover 自述不是授权证据"；同一个答案下轮执行者/审计者看到的是截断的 6 条问答摘要；只有 `checkChange` 会改章程，而且会**丢字段**（见 2.6） |

**自相矛盾的本质**：章程里既有"不可变的考卷"，又有"任务要交的作业"；既有"声明式计划"，又有"确认时的状态快照"；既有"机械判据"，又有"自然语言判据"。它们在同一个 JSON 对象里没有类型区分，流程却要求每个门都拿它当唯一权威。

### 2.2 根因二：两套"完成定义"——机械检查 vs 自然语言 brief

- **案例 ead0ff M3**：阶段 `checks` 只有 C1（typecheck + 全部测试），执行者让 C1 全绿（176/176）。`brief` 写了两条自然语言验收："单方法 ≤ 120 行"、"planTurnOpen 覆盖压缩门与模型兼容回退"。
  - 审计 #9：`not_met`——"prompt() 仍是约 630 行，未达 120 行"；"planTurnOpen 尚未覆盖压缩门与模型兼容回退"。
  - 执行者继续拆，审计 #12 再 `not_met`——"prompt() 约 312 行仍远超 120"。
  - 触发 `audit_exhausted`（审计上限 2 次）问题卡，人答"继续迭代（重置计数）"。
  - 执行者第 5 轮把 prompt() 整体搬到 `turn-run.ts`，prompt() 只剩 41 行，审计 #14 才 `met`。
  - 同时执行者在交接单里自述："压缩门问题仍待裁决：章程要求 planTurnOpen 覆盖压缩门，但通用会话路径没有该字段，需确认是否允许行为调整"——**一条审计者按 brief 坚持、但客观上不可行/语义不清的要求，拖了两轮审计 + 一张人工问题卡**。
- 另一面，审计者又是必要的：`4ba4e119` 审计 #15 发现"入口公开方法 `getAgentTools` 返回类型被收窄"——这是合理的行为契约问题，但这类要求也没有提前写进可核对的验收项/约束，只能靠审计者的自由判断。

**结构问题**：
1. `brief` 是自由文本，既能当上下文，又能被审计者当硬性判据；规划提示词没有强制"所有会被审计当真的标准必须落到 `acceptance` 项/检查上"。
2. 审计输出没有绑定到"哪条验收项/约束/检查不满足"；`parseAuditResult` 只校验 `concerns[].item/evidence` 非空和锚点存在，不校验它对应章程里的哪一条。
3. `not_met` 没有"不可行/需要改章程"的出口：执行者无权改 brief，审计者只能反复 not_met 或 needs_human，宿主只能数到上限后弹问题卡"继续/停止"。

### 2.3 根因三：「考卷不可改」与「任务就是改考卷/被冻结文件」直接冲突（当前最严重）

这是最近三连跑 13 张问题卡里 12 张的直接来源。

**案例 `auto_ce3f9cd40f07`**：
- 章程 M1 的 `brief` / 验收项 A2 / 需求 R2 明确要求："把 `server/plugins/plugin-split.test.ts` 的 `ENTRY_MAX` 从 300 收紧到实测入口行数（≤40）"。
- 但 C7 的命令是 `npx vitest run server/plugins/plugin-split.test.ts`，`extractCommandFiles` 提取出该测试文件，确认时把它放进冻结闭包；执行者一改就触发 `closure_violation` / tamper。
- 问题链：
  1. `aq_a5d36d9257b5`（M1，执行者）："目标要求收紧 `plugin-split.test.ts`，但该文件冻结，改了就 closure_violation" → 人答 `keep-frozen`（跳过棘轮）。
  2. `aq_e98adf4231d2`（M4，执行者）："冻结的 `plugin-ratchet-phase3.test.ts` 断言 `ENTRY_MAX` 必须等于实测 32（当前 300），保持冻结就无法收口" → 人答 `unfreeze`（解冻并收紧棘轮）。
  3. `aq_d1727b67cd9a`（宿主 tamper）："冻结工件 `plugin-split.test.ts` 被修改" → 人答 `accept`。
  4. `aq_d50c39b3a5fa`（执行者）："已收紧到 29/398/3043，但宿主快照仍是旧值，run_checks 被拒" → 人答 `refresh`。
  5. `aq_82967daa0ede`（宿主 tamper，**与上一条间隔 15 秒**）：同一文件再次被改 → 人又答 `accept`。
- 期间执行迭代 #8、#9 直接 `failed`：「验收工件/冻结闭包被修改：server/plugins/plugin-split.test.ts」，白耗两轮执行。
- 更根本的是：**规划者放进 `acceptanceFiles` 的宿主验收测试 `plugin-ratchet-phase3.test.ts` 自己断言"ENTRY_MAX/MODULE_MAX/TOTAL_MAX 等于实测值"**（A6/R6）。代码拆小 → 实测值变 → 常量必须改 → 常量在冻结文件里。这是一个**从诞生起就不可满足（除非篡改或停止拆解）的考卷**。规划/校验阶段完全没有人发现。
- `acceptanceFiles` 与 `verificationInputs` 还把 `vitest.config.ts`、`tsconfig.*.json` 等列入冻结；任务本身又需要这些文件配合，边界非常容易踩。

**案例 `auto_4100354bc7d7`**（链式接续出来的下一个任务）：
- 目标："后续若再拆模块，先降其它模块行数再调低棘轮常量"；M2 验收 A3/R4："棘轮常量已按实际上限收紧且不低于实际值"。
- 但 `tests/unit/plugins-split-ratchet.test.ts` 在 `acceptanceFiles` 里（宿主 bundle，永久冻结），`server/plugins/plugin-split.test.ts` 也在冻结闭包里。
- 结果：M2 执行迭代 #3、#6 两次 `failed`「验收工件/冻结闭包被修改」，宿主两次 tamper 提问（`aq_845769b5fcea`、`aq_685421c78762`），人都只能选"接受修改并刷新快照"。目前 M2 已过，M3 仍在跑。

**为什么是结构问题而不是偶发**：
1. 冻结集合的推导规则是"检查命令里出现的测试/脚本文件 + `checkFiles` + `verificationInputs` 展开 + 传递 import 闭包"，它把**仓库自带的、本身属于交付物的守卫/棘轮测试**和**宿主新写的验收测试**混为一谈，统称"考卷"。
2. 任务类型里天然存在"修改测试/守卫/棘轮/文档断言"的自指任务（这次三连跑全是），设计文档只考虑了"实现代码 + 不可改的验收测试"这一种形态。
3. 棘轮/行数/阈值这类**对可变实现的度量断言**，被写成了"冻结测试文件里的常量等于实测值"，而不是宿主可执行的一等度量检查（metric check）。
4. 人的"接受修改"只是单文件哈希替换（`applyQuestionEffects` 的 tamper 分支只更新该路径的 bundle 行或 frozen 行 + blob），**没有原子重算整份快照/闭包/缓存**，没有把"该文件可改"写进章程/授权账本，也没有改掉 M1/M2 的目标文本——所以下一轮执行者仍然被要求改，改完再 tamper，循环。
5. `checkChange` 应用路径还有一个隐藏 bug（见 2.6）：会把 `requirements/acceptance/acceptanceFiles/verificationInputs/productionRoots` 全部剥掉。

### 2.4 根因四：流程顺序、环境、协议与检查命令的隐含假设冲突

检查命令是"不可变的考卷"，但命令里藏着大量**流程假设**，确认时没人校验：

| 现象 | 案例 | 根因 |
|---|---|---|
| 先提交再跑 `vitest --changed` 必然 0 用例 | b6baada C2（`aq_33c485385229`、`aq_ba8869e50d35`、`aq_d5ec5399d3fa` 连问三次） | 宿主在 `loop.ts:1418-1432` 先 `commitShadow` 再对 `HEAD` 跑检查；vitest `--changed` 只看工作树未提交改动。执行者三次解释、人三次回答，前两次答案没绑定 `checkChange` 所以章程没变 → 再问。当前起草提示词已加警告，但仍是"靠提示词"，没有检查级校验 |
| 检查命令被安全筛选误拒 | b6baada C3 `npm run format:check` 连续 7 轮 `denied`「检查命令包含危险的系统操作」 | 当时的 `format` 规则误伤（当前 `check-screen.ts` 正则已修，但说明命令筛选与规划提示词之间缺少回归/预检） |
| 基线红的结构检查被放进必过门 | b6baada C3 基线 397 个 CRLF 文件 → 改 7 轮全红；"全仓格式化"越过"只改相关模块"约束；授权只在交接单自述 → 审计 needs_human | 没有 `baseline: red-to-green / keep-green / informational` 类型；基线红检查不阻断确认，也没有"已知基线失败豁免"类型；约束是否可越权只能靠审计者读自然语言 |
| 检查环境没有 node/npx | e2792eb 基线 11 条检查全部 exit 127（`aq_df68dc93879b`）；ead0ff 基线 C1/C2/C8/C9 也 exit 127 | `buildCheckEnv()`（`io/checks.ts:53-55`）继承 App 进程环境，App 不是从用户登录 shell 启动时 PATH 里没有 fnm 的 node；`confirm()` 和自动确认**不校验基线结果**，直接进 `prepare`/迭代；人答"用的是 FNM 啊"后才手动修好 |
| reporter 协议不一致 | ead0ff C1 `npm run typecheck && npx vitest run --reporter=json`：vitest 5 的 json reporter 默认写 `.vitest/json/output.json`，宿主只从 stdout 解析 → 基线失败、迭代 #1 失败；执行者被迫改 `vitest.config.ts` 把 JSON 打到 stdout | 宿主没有统一的检查适配器/输出文件回退；起草提示词只说"输出里需含 numTotalTests"，没有在确认前验证 reporter 真的可解析 |
| `minTests` 语义偏弱 | ce3f9cd C2–C5 `npx vitest run ... -t "M1" --reporter=json`：1/4 通过即 ok（其余 3 个被过滤跳过）；4100354 的 C2 也出现 5/9 通过就 `too_few_tests` | 过滤后 skipped 未计入门槛；`minTests` 是"至少通过 N 个"而非"目标测试集全过"；弱检查在阶段门里照样绿灯 |
| 数值阈值写在 shell flag + brief 两处 | 4ba4e11 C4–C9 `plugin-split-guard.mjs --entry-max=... --total-max=3100`；C7 连续 5 轮 7/9→8/9；执行者问 `--total-max` 是否含入口 | 度量规则属于"宿主度量检查"而不是自然语言/第三方脚本参数；阈值与语义没有结构化定义，规划者靠猜，执行者靠试 |
| 交付/环境脆弱 | e2792eb `git bundle`「Refusing to create empty bundle」→ `delivery_blocked` 问题卡；应用后冒烟因 node module loader 失败回滚，之后又应用成功 | 非 git/空树等形态在构建工件前没分类；环境问题没有区分"可重试"与"需要人" |

### 2.5 根因五：审计、变异反证与检查类型不匹配

- **变异反证对所有 `cmd` 检查一视同仁**（`loop.ts:2282` `cmdChecks = doneChecksSpec.filter(c => c.cmd && !c.expect)`）：
  - 文档 grep（ead0ff C8）、lint/协议同步/生产构建（b6baada C4/C5）、既有守卫测试（4ba4e11 C2）撤销实现后当然仍通过 → `too_weak` → `mutation_weak` 阻塞问题卡 3 次，人每次都只能"接受为待复核弱判据"。
  - 这是**可预知的确定性噪声**，应该在检查分类时就决定 `mutation: required / optional / skip`，而不是运行到终局再问人。
- **`mutation_dirty` 问题循环**（ce3f9cd 同一迭代连问 4 次：`aq_c0bc55c2fe9b`、`aq_e6642149bed9`、`aq_5ddfca7c803f`、`aq_79fd955afad0`，约 50 分钟）：
  - 当时问题选项只有 `continue / stop`，而 `applyQuestionEffects` 只处理 `optionId === "clean"`；答 `continue` 不改变任何状态，宿主在同样脏的影子上重跑同一反证，再弹同一问题。
  - 当前 `loop.ts:2348-2352` 已加上 `clean` 选项、`service.ts:1137-1146` 处理 `git reset --hard HEAD`，但"continue"仍然不做任何清理/诊断；如果脏是别的原因（`git restore` 失败、检查写文件、CRLF），照样循环。问题卡缺少**指纹去重与重复上限**。
- **审计上限只数次数**：`audit_exhausted` 的问题选项是"继续迭代（重置审计计数）/ 停止"，人答"继续"只是把 `row.audits = 0`（`service.ts:1129-1136`），不改变执行者的提示词、不要求审计者给出可执行诊断、不提供修订章程的选项。ead0ff M3 就是靠执行者自己猜"把 prompt 搬走"才过关。

### 2.6 根因六：人的决定不在状态机里，问题卡成了唯一冲突解决器

1. **回答不是命令**：`answerQuestion` 只对带 `checkChange` 的选项改章程；其它回答只是把 `answer` 存进问题行，然后下一轮执行者/审计者提示词里塞"最近 6 条已答问题"（`loop.ts:1239-1243`），截断到 300/500 字。审计提示词虽然写了"已确认的约束/豁免请纳入考虑"，但 b6baada 审计 #13 明确说"阶段原文要求只读，工作区已有改动，交接单的'按授权'只是执行者自述，工作区里没有授权证据"——**授权的权威副本不存在**。
2. **`checkChange` 会剥掉验收字段（P0 代码 bug）**：
   - `pure/charter.ts:407-420` `applyCheckChange` 调 `validateCharter`；
   - `pure/charter.ts:270-404` `validateCharter` 返回对象只保留 `version/goal/constraints/checks/milestones/done/budget/models/pipeline`，**不保留 `requirements/acceptance/acceptanceFiles/verificationInputs/productionRoots`**（这些由 `pure/layers.ts:177-197` 的 `validateAutoCharter` → `validateAcceptance` 附加）；
   - `service.ts:1009-1037` 用 `applied.charter` 写回 `charterJson` 并调 `snapshotAcceptance` → 验收追踪、bundle、verificationInputs 全部丢失，冻结闭包被按"空 bundle、无 verificationInputs"重算。
   - 结果：人一旦选了带 `checkChange` 的选项，章程被静默降级成旧式弱章程，后续 assurance/caveat/报告全部失真。两个校验器并存是结构性隐患。
3. **选项与效果没有单一注册表**：`applyQuestionEffects` 用 `kind + optionId` 的 if 链，和 `loop.ts` 生成问题的地方各写一份；`mutation_dirty` 的 `clean` 曾经只在效果侧存在、选项里没有；`stagnant/error` 的 continue 靠 `progressCutoff` 读 `meta.afterIdx`；`confirm_milestone` 的 continue 根本没有 effect 分支，只是把状态改回 running 后 `completeMilestone` 再看。选项文案写"刷新快照"但实现只更新单文件哈希，名实不符。
4. **重复/并发提问**：ce3f9cd 中执行者 `raise_question`（刷新快照）与宿主 tamper 检测在 15 秒内各生成一张阻塞问题卡（`aq_d50c39b3a5fa`、`aq_82967daa0ede`），两张都要人答；没有按 `(runId, kind, files, stateFingerprint)` 去重。
5. **`answerQuestion` 的续跑条件**：所有阻塞问题答完才续跑；非阻塞问题默认用默认值继续但也会一直留在 UI 里等人看，人答了也不一定被应用（如 b6baada 对 C2 的非阻塞建议）。

### 2.7 根因七：链式接续把矛盾复制给下一个任务

- `maybeChainNextRun`（`service.ts:518-538`）在应用成功后读**最新一条 handover 的 `nextSteps`**，用 `deriveAutoNextGoal`（`packages/protocol/src/index.ts:1640-1646`）拼字符串：

  ```ts
  return `接续「${goal.slice(0, 90)}」的后续工作：${steps.join("；")}`;
  ```

- 实际产物：
  - `ce3f9cd` 目标：`接续「继续 Phase 2 的巨型模块拆解：把 server/plugins.ts（约 2600 行）…」的后续工作：后续如需扩容：先说明理由，再同步调低 server/plugins/plugin-split.test.ts 的 ENTRY_MAX/MODULE_MAX/TOTAL_MAX；保持入口只做装配与再导出，新增插件能力放进对应单一职责模块`
  - `4100354` 目标：`接续「接续「继续 Phase 2 的巨型模块拆解：…」的后续工作：无：当前阶段验收全部达成；后续若再拆模块，先降其它模块行数再调低棘轮常量`
- 问题：
  1. **嵌套截断**：`goal.slice(0, 90)` 会把上一轮已经是"接续…"的目标再包一层，语义越来越糊。
  2. **不筛"无后续"**："无：当前阶段验收全部达成"被当成下一步任务塞进目标。
  3. **不校验可行性/冲突**：nextSteps 让下一个任务"调低棘轮常量"，而棘轮测试是冻结的——新任务从出生就带着上一轮的矛盾；`autoConfirmCharter=true` 又跳过确认，直接开跑。
  4. **不携带约束/冻结策略/验收资产**：只带 `workspaceId/goal/docPaths/model/models/thinkingLevel`，上一轮的"不要改验收工件"等约束和授权都不继承。
  5. **触发时机**：在人工应用成功后立刻建下一个任务（时间戳与 apply 同毫秒级），人还没来得及看报告。

### 2.8 根因八：起草脆弱与双轨控制面

- **起草**：10 次起草迭代 3 次失败（30%）：`de2dd8` #0「章程必须是 JSON 对象」；`73c206` #0「输出不是合法 JSON 对象」、#1 超时 → run `failed`「内部错误：章程缺失」，两次尝试各消耗约 110 万 input tokens（探索整个大仓 + 一次输出巨型 JSON）。当前代码已把"失败无章程恢复"改回 `drafting`，但仍是一次性长会话 + 最多 2 次重试，没有增量提交/结构校验/修复循环。
- **双校验器**：`validateCharter`（legacy）与 `validateAutoCharter`（含 pipeline/acceptance）并存，前者被 `applyCheckChange` 使用（见 2.6），且后者只在 confirm/edit 用；起草阶段 `layer-runtime` 用哪个校验取决于路径。
- **双控制面**：`charter.pipeline` 声明了槽位（draft/executor/checks/review/finalReview/mutation/report）与节点（model/host/skip），但 `loop.ts` 仍用硬编码状态机决定顺序与门禁，只在选模型/跳过时读 `slotNodeFromPipeline`。例如 `review: {kind:"skip"}` 可以跳过审阅，但 `acceptance` 里 `reviewOnly` 的验收项仍会在交付时变成 caveat，确认页/规划器/assurance 计算之间没有一致性约束。`charter.pipeline`、`run.pipelineJson`、设置默认、`loop.ts` 四处定义"流程"，优先级在运行时才解析。
- **可观测性（复核更正）**：`auto_invocations` 的 58 行是 29 次模型调用的**调用树**（父行 `review`/`draft` 节点 + 子行 `review/try-1` 尝试节点），不是重复记账；但父行与子行携带同一份 `tokens_json`，UI/统计若把整棵树求和会双倍计数，成本口径需要明确只取叶子/尝试节点。

---

## 3. 目前容易出的问题清单（按优先级）

| 级别 | 问题 | 典型触发 | 现有兜底 | 应有行为 |
|---|---|---|---|---|
| P0 | 冻结文件与任务交付物重叠（棘轮/守卫/测试/配置） | 任务要求收紧测试常量、加/改测试、改构建配置 | 运行时 tamper 问题卡，人反复接受/刷新 | 编译期冲突检测 + 考卷/作业类型分离 + 一等 metric 检查 |
| P0 | 检查不可运行（PATH 缺 node/npm、reporter 不解析、命令被误拒）仍自动确认开跑 | App 非登录 shell 启动；vitest JSON 写文件；命令筛选误伤 | 跑 3–7 轮失败后 stagnant/提问 | 确认前/首轮前 preflight 分类，环境/协议错误直接阻断并给出修复 |
| P0 | 检查语义依赖流程顺序/工作树状态（`--changed`） | 先提交后检查 | 提示词警告（弱） | 检查适配器/静态规则在编译期拒绝或改写（传基线提交/全量） |
| P0 | 自然语言 brief 可被审计当硬标准，且无"不可行"出口 | 审计按 brief 数字/行为要求反复 not_met | 审计上限 → 问"继续/停止" | 完成定义唯一化：验收项→检查/reviewOnly；审计只能对已登记项判 not_met |
| P0 | `checkChange` 丢 `requirements/acceptance/acceptanceFiles/verificationInputs/productionRoots` | 人选带 checkChange 的选项 | 无 | 单一 `validateAutoCharter`，保留/重算验收字段并原子刷新快照 |
| P0 | 人的决定不落状态（授权只在 handover/问答摘要） | "全部格式化"、解冻、接受弱判据 | 审计 needs_human | 类型化 DecisionLedger + amendment，所有提示词/门禁读同一份 |
| P0 | 问题循环/重复/无效选项（mutation_dirty ×4、tamper 重复、同一问题多次问） | 答 continue 不改状态；同一文件被改两次 | 无 | 选项=effect 注册表；指纹去重；重复上限；确定性冲突自动处理 |
| P1 | 变异反证不区分检查类型 | lint/typecheck/build/文档 grep | mutation_weak 问人 | 检查 `kind` + `mutationPolicy`；结构/度量检查跳过，弱判据自动记 caveat |
| P1 | 基线红结构检查进必过门、缺基线豁免类型 | 全仓 format:check 397 文件红 | stagnant/审计 needs_human | 每检查 `baselinePolicy`；已知基线红走豁免+到期+caveat，不进阶段门 |
| P1 | 链式接续拼字符串、继承矛盾、不筛"无后续" | `deriveAutoNextGoal` | 无（默认开） | 结构化 `followUps` + 可行性校验 + 去重 + 默认关闭自动接续 |
| P1 | 阶段 brief 要求"只读"却靠执行者自觉 | b6baada M1 | 审计发现后 needs_human | 阶段 `mode: readonly` 宿主强制工具权限/写入拒绝 |
| P1 | 审计 token 预算中途打断 / 预算口径不一 | 4ba4e11 #13（错误 40M，章程 80M） | 失败后续跑 | 预算口径统一为章程；审计开始前预留/检查，不中途杀 |
| P1 | 起草一次性巨型输出易失败 | de2dd8 / 73c206 | 2 次重试后 failed | 两阶段起草 + 工具化 `submit_charter` 增量校验/修复；失败保持可重试 |
| P1 | pipeline 与 loop 双控制面、skip 与验收/assurance 不联动 | `review: skip` + reviewOnly 项 | 交付时变 caveat | 单一编译后的执行计划；skip 能力受验收/风险约束 |
| P2 | 交付/clean room 环境脆弱（空 git bundle、冒烟回滚） | 非 git/空树/loader 错误 | delivery_blocked 问题卡 | 工件形态先判定；环境错误分类重试/修复，不轻易问人 |
| P2 | 调用树父子行 tokens 重复口径 | 整树求和会双倍计费 | 无 | 成本统计只取叶子/尝试节点，UI 标注聚合关系 |
| P2 | 弱检查门槛（`-t` 过滤 1/4 通过即绿） | 过滤测试 | 无 | 统计 skipped/failed；按目标测试集全过判定 |

---

## 4. 升级方案：从"运行时问人"到"编译期无矛盾 + 运行时自愈"

### 4.1 五条设计原则

1. **单一事实源 + 投影**：章程拆成类型化、各归其主的部分；执行者/审计者提示词、宿主门禁、UI、报告都从同一份**编译后的执行计划（Execution Plan）**投影，不再各自解释。
2. **考卷与作业分离**：`VerificationSpec`（不可变考卷）与 `DeliverableSpec`（可变作业）分开声明；冻结清单由二者差集推导；任何"任务要求改冻结文件"在编译期直接报错。
3. **完成定义唯一且机械化**：每个阶段验收项必须映射到检查（`checks`）或显式 `reviewOnly`（审阅/人）；`brief` 只是上下文，不作为独立否决依据；审计的 `not_met` 必须引用已登记的验收项/约束/检查。
4. **决定即状态**：人的每个回答/授权/豁免都是类型化 `amendment`（带作用域、效果、有效期、前后 `charterRev`），原子应用并写 `DecisionLedger`；所有角色与门禁读同一份账本。自由文本只是备注，不是授权。
5. **确定性冲突宿主自愈，人只做策略与风险判断**：环境/协议/冻结/反证脏/重复问题等由宿主自动分类、修复、重试或降级为 caveat；只有真正的价值取舍、高风险变更、需要放宽判据时才问人，且一次问清、问完生效。

### 4.2 目标模型：章程 v3 拆分

```ts
interface AutoCharterV3 {
  version: 3;
  contract: {
    goal: string;
    rootGoalId?: string;            // 链式任务共用，避免"接续「接续「…」」"
    parentRunId?: string;
    constraints: string[];
    nonGoals: string[];
    mutablePaths: string[];         // 作业范围（可改）
    protectedPaths: string[];       // 额外保护（风险门禁用）
    budget: AutoBudget;
    reviewPolicy: { askMilestones?: string[]; default: "auto" | "ask" };
  };
  plan: {
    milestones: Array<{
      id: string; title: string; brief: string;   // brief 仅上下文
      mode: "readonly" | "write";
      writePaths?: string[];                      // write 阶段的允许写入范围（可空=作业范围）
      acceptance: Array<{
        id: string; statement: string;
        verify:
          | { kind: "checks"; checks: string[] }
          | { kind: "review"; reviewer: "auditor" | "human" }
          | { kind: "metric"; metric: string; op: "le" | "lt" | "ge" | "gt" | "eq"; value: number };
        requirementRefs: string[];
      }>;
    }>;
  };
  verification: {
    requirements: AutoRequirement[];
    checks: Array<AutoCheckV3>;     // 每条带 kind / baselinePolicy / mutationPolicy / artifacts
    acceptanceFiles: AutoAcceptanceFile[];
    verificationInputs: string[];
    productionRoots: string[];
  };
  done: string[];                   // 引用 checks 或 metric id
  pipeline?: AutoPipeline;          // 编译进 Execution Plan，不再是第二控制面
}

interface AutoCheckV3 {
  id: string; desc: string;
  kind: "acceptance" | "regression" | "structural" | "metric";
  baselinePolicy: "red-to-green" | "keep-green" | "informational";
  mutationPolicy: "required" | "optional" | "skip";
  artifacts: "bundle" | "repo" | "none";   // bundle=宿主新验收；repo=仓库自带测试/脚本
  freeze: "immutable" | "mutable" | "review-on-change";
  run:
    | { cmd: string; reporter: "json" | "assertions"; minTests?: number; minAsserts?: number; outputFile?: string }
    | { expect: AutoCheckExpect }
    | { metric: "file-lines" | "glob-lines" | "json-count" | "assert-script"; target: string; script?: string };
  checkFiles?: string[];
  timeoutMs?: number;
}
```

**关键变化**：

- `checks[].kind` 决定：baseline 分类、变异策略、是否进阶段门、是否触发 caveat；不再靠 `successMarker/expect` 猜强弱。
- `artifacts` + `freeze` 决定冻结：只有 `artifacts:"bundle"` 的宿主验收工件、`freeze:"immutable"` 的检查输入才进 `FreezeManifest`；`regression` 的仓库测试默认 `freeze:"review-on-change"`（改了要审计/人确认未削弱断言，但不阻塞为 tamper），除非它被声明为纯考卷。
- **度量类检查一等公民**：行数棘轮、模块数、总行数、`ENTRY_MAX ≤ 15` 等由宿主 `metric` 检查直接测量（目标在章程里，宿主执行、clean room 复验、报告展示）；仓库里的 `plugin-split.test.ts` 可以作为 `regression` 保留，但它不再承担"必须与实测值相等的常量"这种自指职责。这样"拆代码 → 行数变小 → 棘轮满足"自动成立，不再需要改冻结测试。
- `DecisionLedger`（新表 `auto_decisions` 或 `auto_events` 扩展）：

```ts
interface AutoDecision {
  id: string; runId: string; at: number; actor: "human" | "host";
  type: "waive_baseline" | "accept_tamper" | "unfreeze_verification" | "waive_mutation"
      | "change_check" | "continue_after_exhaustion" | "approve_risk" | "set_review_ask" | "reject_chain";
  scope: { milestoneId?: string; checkId?: string; paths?: string[]; iterationIdx?: number };
  payload: Record<string, unknown>;
  charterRevBefore: number; charterRevAfter: number;   // 每次决定产生新 revision（或显式 no-op）
  effectFingerprint: string;                            // 用于问题去重/回放
  expiresAt?: number;
}
```

- **`FreezeManifest` 派生**：`(charterRev, decisionRev) → { immutablePaths: hash[], reviewOnChangePaths, mutablePaths }`，任何 amendment 都走 `recomputeSnapshot`（全量 bundle+闭包+哈希+清相关检查缓存），不允许单文件局部刷新。

### 4.3 一致性编译器（Charter Consistency Compiler）

在起草产出、人工编辑、确认、自动确认、回答 `checkChange`、链式接续创建时，统一跑纯函数 + 预检：

**A. 静态一致性（零 IO，`validateAutoCharter` 单一入口）**
1. 引用完整性：`done ⊆ checks`、阶段 `checks ⊆ checks`、验收项 `checks` 存在且不重复、`requirementRefs` 存在、需求全被引用。
2. **冻结冲突检测**：计算 `immutablePaths`（bundle + 闭包 + `freeze:"immutable"` 的检查输入）；若 goal/constraints/brief/acceptance statement 中出现"修改/更新/收紧/删除/新增 + 路径"且路径命中 `immutablePaths` → 校验失败（带路径与所在阶段/验收项）；若检查是 `kind:"acceptance"` 且断言"某个测试文件常量等于实测值"（正则 + metric 检测）→ 要求改为 `metric` 检查或把该文件标 `mutable/review-on-change`。执行者提示词中显式列出 `frozenPaths` 与 `editablePaths`。
3. **完成定义 lint**：brief 中出现的数字/绝对化标准（"≤ N 行"、"必须包含 X"、"通过 Y"）若没有对应 `acceptance` 项 → 警告并要求规划者补验收项或标为 `advisory`；`reviewOnly` 项必须在确认页显式列出。
4. **检查类型策略**：`structural` 不得 `baselinePolicy:"red-to-green"`；`red-to-green` 必须 `reporter` 结构化；`mutationPolicy:"required"` 只能给 `acceptance`；`minTests ≥ 1` 时校验 reporter/输出方式（见 4.4）。
5. **pipeline 一致性**：编译 `pipeline` 成 `ExecutionPlan`；`review: skip` 仅当阶段无 `reviewOnly`/人审项且风险允许；`finalReview: skip` 同理；把 assurance 影响在确认页提前展示。
6. **链式任务**：`rootGoalId/parentRunId` 必填；目标不得再嵌套"接续「…」"；`followUps` 必须结构化且通过同样的冲突检测，否则不自动创建。

**B. 运行前预检（确认后、首次执行迭代前，自动确认也必须等它通过）**
1. 解析工具链环境（见 4.4），确认 `node`/`npm`/包管理器可执行；记录 `envFingerprint`，执行者 shell/检查/clean room 用同一份。
2. 在干净 baseline 上试跑每条检查，按结果分类：
   - `env_unavailable`（exit 127/ENOENT/loader 错误）→ **阻断**，给修复动作（定位 node、写入工具链配置、重试预检），不创建执行迭代；
   - `denied`（命令筛选拒绝）→ 阻断并指出规则（如 `format C:` 才会被拒，`npm run format:check` 放行）；
   - `protocol_error`（无 JSON / 无 `APP_CHECK_RESULT`）→ 阻断，提示改用宿主适配器或 `outputFile`；
   - `zero_tests`（结构化检查跑出 0 用例）→ 阻断；
   - `baseline_red_expected`（`red-to-green` 的 acceptance）→ 通过，记录基线；
   - `baseline_red_unexpected`（`keep-green`/`structural` 红）→ 阻断，除非人显式 `waive_baseline`（写入 DecisionLedger，带到期/影响范围，报告 caveat）；
   - `flaky`（重复两次不一致）→ 阻断/要求换检查。
3. 预检结果摘要进入确认页/自动确认日志；任何阻断项在 `awaiting_confirm`/`needs_input(preflight)` 出**一张汇总卡**（不是每轮问一次）。

### 4.4 检查运行时升级

- **宿主检查适配器**：提供 `app-check` 风格的内置包装（或生成器）：
  - `vitest`：自动加 `--reporter=json --outputFile=<tmp>`，宿主读文件回退 stdout；`minTests` 语义改为"目标测试全部通过（failed=0、skipped 计入报告，`minTests` 按预期总数校验）"；
  - `tsc`：exit code + 输出解析；
  - `prettier --check` / `eslint` / `oxlint` / `build`：作为 `structural`，只判 exit code/成功标记，`mutationPolicy:"skip"`；
  - `metric`：`file-lines` / `glob-lines` / `json-count` / `assert-script`，阈值存章程，宿主在基线/每轮/clean room 计算并写证据。
- **工具链环境解析**：在启动时/预检时解析用户登录 shell 的 PATH，或探测常见版本管理器目录（fnm/nvm/volta/asdf/Homebrew/系统路径），合并进 `buildCheckEnv()`；把解析结果（node/npm 路径、版本、shell）写入 `envFingerprint` 并在 UI 显示。执行者、检查、clean room、apply 冒烟共用同一环境。Windows 下特别注意 Git Bash 与 fnm 目录。
- **检查命令静态规则**：`--changed`（裸）在"先提交后检查"流程下静态拒绝或自动改写为 `--changed=<baseline>`；禁止依赖工作树脏状态的命令（`git diff` 作为唯一判据等）需要声明 `requiresDirtyTree` 并由宿主在提交前跑，否则校验报错。规则和提示词同步更新。
- **基线策略**：`red-to-green`（新验收）、`keep-green`（回归/结构）、`informational`（只进报告）；`waive_baseline` 有作用域（某检查/某路径）与到期时间，阶段门不再把已豁免的基线红算失败，但在报告里显式列 caveat。
- **变异反证策略**：`mutationPolicy` 由检查类型决定；`required` 只对 `acceptance` 的行为检查；`skip` 对 `structural`/`metric`/`expect`；`optional` 对 `regression`（抽样，`too_weak` 自动记 caveat 不弹问题）。`mutation_dirty`：宿主先 `git reset --hard HEAD` + `git clean -fd`（仅影子内，白名单）+ 重试一次；仍脏则记 `not_proven` caveat 并继续交付/报告，**不弹问题**；若检测到工作区被外部破坏才升级为阻塞。

### 4.5 流程状态机与问题卡治理

**问题类型策略表（建议默认）**：

| kind | 默认处理（自动） | 何时问人 | 选项/效果 |
|---|---|---|---|
| `tamper`（文件命中 immutable） | 自动用快照还原影子文件 + 通知执行者（提示词列出 frozenPaths），首轮不弹卡；重复 2 次才升级 | 同一文件重复被改 / 删除 / 安全敏感 | 还原；接受并成为 amendment（原子刷新全量快照+更新目标/验收项）；停止 |
| `tamper`（文件是 `review-on-change`/mutable） | 记录 diff + 标记报告，由审计/人复核，不阻塞 | 风险门禁命中（受保护路径） | 同上 |
| `closure_violation` | 给出具体违规 import/文件；先自动把新文件移到 bundle/verificationInputs 建议给执行者，不直接问 | 执行者两轮无法修复 | 继续/改章程/停止（改章程走 amendment + 重算快照） |
| `stagnant` | 先做失败归因（env/denied/baseline/unsatisfiable/frozen 冲突）；能自动修复的修复；不能则生成 amendment 草案 | 归因后仍需取舍 | 修订检查/豁免基线/继续/停止 |
| `audit_exhausted` | 要求审计输出结构化诊断（未满足的验收项 id + 原因 + 建议修订）；宿主自动把可机械化的建议转成 amendment 草案 | 需要放宽/改变需求 | 修订章程/接受 reviewOnly 豁免/继续/停止 |
| `audit_needs_human` | 附上 DecisionLedger 与验收矩阵 | 真正越界/风险/取舍 | 继续/接受阶段/改章程/停止（效果写 ledger） |
| `confirm_milestone` | 仅当 `reviewPolicy.askMilestones` 显式列出（默认无） | 高风险节点 | 继续/停止 |
| `mutation_weak` | 结构/度量/回归检查自动记 caveat，不问；`acceptance` 且策略要求严格才问 | 严格策略下 acceptance 弱 | 接受 caveat / 修订检查 / 停止 |
| `mutation_dirty` | 自动清理+重试一次；仍脏记 caveat 继续 | 影子完整性受损 | 清理重试/停止 |
| `delivery_blocked` | 先区分非 git/空树/环境错误：格式回退 file_bundle；环境错误修复重试 | clean room 业务失败/多次环境失败 | 继续迭代/编辑章程/停止 |
| `error` | 宿主修复（index.lock/保留名/CRLF）+ 带 lastError 重试；连续 3 次才问 | 连续同类失败 | 继续重试（带诊断）/停止 |
| 执行者 `raise_question` | 选项必须带结构化 `effect`（至少 `none`/`note`/`checkChange`/`amend`）；非阻塞必须带默认；宿主校验 effect 可执行 | 阻塞且无默认可行 | 选项即命令；自由文本仅备注 |

**通用机制**：

1. **选项 = 效果注册表**：`QUESTION_EFFECTS: Record<kind, Record<optionId, EffectFn>>`，问题生成与效果处理引用同一张表；单测枚举所有生成点，保证每个 option id 有 handler；`checkChange` 等 effect 在问题创建时先做干跑校验。
2. **指纹去重与回放**：`fingerprint = sha256(kind + scope + relevant state)`（如 tamper 用文件列表+当前 HEAD+快照哈希；mutation_dirty 用 checkId+HEAD+status；stagnant 用失败检查集+签名）。同指纹已答 → 直接回放已记录效果或转入修复路径，**绝不再次提问**；同指纹未答仍打开 → 复用已有问题卡不新建。每 run 设问题预算（如 8 张阻塞），超出转一张汇总卡。
3. **一次决定 = 一次原子迁移**：`applyDecision` 在单个事务/串行队列里完成：校验 → 更新 charter/DecisionLedger → 重算 FreezeManifest/快照/清缓存 → 更新提示词投影 → 记录事件 → 续跑。禁止"接受 tamper 后下一轮再问刷新快照"这种两步操作；UI 上"接受并刷新快照"就是一次原子 amendment。
4. **授权/豁免可见**：执行者、审计者、规划者提示词都带 `DecisionLedger` 摘要（类型、范围、路径、到期）与 `frozenPaths/editablePaths` 列表；审计者不再依赖 handover 自述判断授权。
5. **问题卡 UI 说明"为什么问你 / 每个选项会改什么"**，并提供"以后同类自动按此处理"（写入 run/settings 策略）。

### 4.6 审计与验收契约

- **唯一完成定义**：阶段通过 = 该阶段所有 `acceptance` 项满足（`checks` 绿 + `metric` 满足 + `reviewOnly` 已审阅/人确认）+ 无未豁免的约束违规 + 无未解决阻塞问题。`brief` 只作背景。
- **审计输出强约束**：
  - `met`：逐项列出证据映射（`acceptanceId → check/commit/diff/anchor`），缺一项不能 met；
  - `not_met`：每条 concern 必须带 `acceptanceId` 或 `constraintId` 或 `checkId` + 锚点；宿主校验 id 存在；若审计认为章程漏了验收项 → 输出 `amendmentProposal`（结构化：新增验收项/检查/约束）并判 `needs_human`，不能凭自由文本无限打回；
  - `needs_human`：必须给出选项草案（继续/接受/修订/停止），宿主转成问题卡时沿用。
- **审计次数/预算**：`maxAuditsPerMilestone` 用尽前，每次 `not_met` 必须推进至少一个验收项或给出可执行修订；耗尽时生成"未满足项矩阵 + 修订草案"，选项"按草案修订章程（charterRev+1）并继续"而非空转重置计数。
- **只读/范围约束宿主强制**：`mode:"readonly"` 阶段执行者工具集只给只读（或宿主拒绝写并回滚）；`writePaths` 之外的改动由宿主在提交后检测并按策略拒绝/标记（不靠审计者发现）。授权越界必须来自 DecisionLedger。
- **阶段 `review:"ask"`** 默认只用于高风险/受保护路径；确认页提前展示会暂停的节点。

### 4.7 起草与接续升级

- **两阶段起草**：
  1. 规划会话（只读、限次探索）先产出结构化摘要/草案要点（或直接调用 `submit_charter` 工具分段提交）；
  2. 宿主用 `submit_charter` 做 schema + 一致性编译器校验，把错误逐条反馈给模型在同一会话内修复（最多 N 轮），而不是让模型一次吐出 10KB JSON 再由宿主解析失败重来。
  - 支持从任意 assistant 文本抢救最后一个完整 JSON；支持 JSON repair（截断/尾逗号/注释）；模型会话超时/失败时保留已提交部分。
  - 起草失败 → run 保持 `drafting`/`draft_failed` 可重试状态，带具体错误与"重新起草/编辑目标"动作；不出现 `failed: 内部错误：章程缺失`。
  - 起草提示词明确：冻结/可改路径规则、检查 kind 与 baselinePolicy/mutationPolicy、metric 检查用法（禁止把"常量=实测值"的棘轮测试放进 acceptanceFiles）、所有会被审计当真的标准必须落 acceptance 项、禁止依赖工作树脏状态的命令、单次只读探索上限。
- **自动确认前置**：`autoConfirmCharter` 只有在一致性编译器 + 预检全部通过后才确认；否则停在 `awaiting_confirm` 并展示阻断项，绝不带病开跑。
- **链式接续重做**：
  - 报告/终局交接产出结构化 `followUps: Array<{ id, title, goal, rationale, preconditions, touchedPaths, dependsOnRun }>`；执行者 `nextSteps` 只是草稿，需终局审计/规划器确认后才能成为 followUp。
  - `deriveAutoNextGoal` 废弃；新任务带 `rootGoalId`、`parentRunId`、`chainDepth`（上限可配）、继承 `constraints/mutablePaths/protectedPaths/budget`；`goal` 不得嵌套"接续「…」"。
  - 过滤"无/无需/已完成/当前阶段验收全部达成"等非任务项；若 followUp 的 `touchedPaths` 命中父任务冻结的 immutable 路径或与 `mutablePaths` 冲突 → 不自动创建（或在确认页标红要求人改）。
  - 默认 `autoNextTask` 关闭或仅在 `followUps` 通过校验时开启；自动接续的新任务仍需通过一致性 + 预检才能自动确认。

### 4.8 统一控制面（pipeline × loop）

- 把 `charter.pipeline`、`reviewPolicy`、预算、验收项、检查类型**编译成一份不可变的 `ExecutionPlan`**（槽位节点、阶段门条件、证据要求、caveat 规则、预算）；`loop.ts` 作为解释器按 plan 执行，不再硬编码"检查全绿→审计→…"以外的分支判断。
- 单一编译入口决定：
  - `review: skip` 是否允许（存在 `reviewOnly` 项/高风险/受保护路径时禁止，或强制降 assurance 并在确认页提示）；
  - `mutationPolicy` 抽样范围；
  - 阶段门需要哪些检查/度量/审阅证据；
  - clean room 复验项与 assurance/caveat 计算。
- `charter.pipeline` 在确认时冻结进 plan（`charterRev`），运行中不再从 `run.pipelineJson`/设置回退混用；确认页展示最终 plan 摘要。

### 4.9 持久化、兼容与可观测性

- Schema 增量：`auto_decisions`（或扩展 `auto_events` 带 revision/fingerprint/effect）；`auto_questions` 加 `fingerprint/effect_json/answered_rev`；`auto_runs` 加 `root_goal_id/parent_run_id/chain_depth/plan_json/preflight_json`；`auto_invocations` 已是 `(run_id, iteration_idx, path)` 主键 + upsert（父子节点路径不同，保留调用树语义，只统一 token 统计口径）。
- 旧章程兼容：无 `kind/baselinePolicy/mutationPolicy/artifacts/freeze` 时按启发式推断（`expect`/`successMarker`→weak/structural；`cmd+json/assertions`→acceptance 或 regression；无 `acceptance` 标 `acceptanceTracking:"missing"`），报告标 caveat；旧 `auto_frozen` 语义保留但提示迁移。
- 报告/UI：确认页展示一致性报告（冻结/可改路径、检查类型与策略、预计会暂停的节点、基线预检结果、caveat 预览）；运行页展示 DecisionLedger、问题卡"为什么问/各选项效果"、当前 plan 摘要；问题卡支持"以后同类自动处理"。
- 可观测性修复：调用树 token 统计只取叶子/尝试节点；token 口径统一为章程预算；`auto_checks_meta` 真正写 `envFingerprint`（当前 `prepare` 传 `{}`）；失败/重试原因结构化（`errorKind`）。

---

## 5. 分阶段实施路线

### Phase 0（P0，立即止损，约 1–2 天可落地）

1. **修 `applyCheckChange` 丢字段**：改用 `validateAutoCharter` 并保留/重算 `requirements/acceptance/acceptanceFiles/verificationInputs/productionRoots`；单测覆盖。
2. **冻结冲突 lint + 提示词**：一致性检查（brief/验收项要求改 immutable 路径、棘轮自指测试）；规划提示词禁止把"常量=实测值"测试写进 `acceptanceFiles`；执行者提示词列出 `frozenPaths/editablePaths`。
3. **确认前预检**：基线结果分类（env/denied/protocol/zero_tests/expected red/unexpected red）；env/protocol/denied 阻断（含自动确认）；工具链 PATH 解析（fnm/登录 shell）；vitest json 输出文件回退/适配器；裸 `--changed` 静态拒绝或改写。
4. **问题卡止血**：
   - 选项-效果注册表 + 所有 option id 必有 handler 的测试；
   - 问题指纹去重、同指纹不重复问、问题预算；
   - `tamper` 首轮自动还原、accept 走原子 amendment（全量重算快照，一次生效）；
   - `mutation_dirty` 自动清理重试一次，仍脏记 caveat；`mutation_weak` 对 structural/metric/regression 自动记 caveat；`mutationPolicy` 按 kind；
   - 合并同一迭代内执行者提问与宿主 tamper 检测的重复问题。
5. **接续止血**：`autoNextTask` 默认关闭/在设置页警示；过滤"无/无需继续"；目标去嵌套；nextSteps 命中 frozen 路径或"调低棘轮"类冲突时不自动建任务。
6. **审计契约最小版**：`not_met` 必须引用 `acceptanceId/constraintId/checkId`；brief 中数字标准在起草时 lint 提示补验收项。

### Phase 1（P1，结构改造，约 1 周）

1. 章程 v3 拆分（contract/plan/verification）+ 单一 `validateAutoCharter` + 一致性编译器（静态 + 预检）。
2. `DecisionLedger` + amendment 原子事务（charterRev/decisionRev/FreezeManifest/缓存/提示词投影）。
3. 检查体系：`kind/baselinePolicy/mutationPolicy/artifacts/freeze`、宿主 metric 检查、检查适配器、环境指纹、minTests 语义修正。
4. 审计/阶段门按 acceptance 项重构；`mode: readonly` 与 `writePaths` 宿主强制；`review: skip` 与验收/assurance 联动。
5. `ExecutionPlan` 编译（pipeline + reviewPolicy + 验收 + 预算），`loop.ts` 改为解释器，移除运行时多源回退。
6. 两阶段起草 + `submit_charter` 工具化增量校验/修复；失败保持可重试。
7. 结构化 `followUps` 接续；`rootGoalId/chainDepth`；继承约束；默认不自动接续。

### Phase 2（P2，体验与闭环）

1. 自动处理策略（按 run/全局配置）："以后同类自动处理"、问题预算与汇总升级。
2. 交付/clean room 韧性：工件形态预判（非 git→file_bundle 不尝试空 git bundle）、环境错误分类重试、apply 冒烟与回滚诊断。
3. 报告/UI：确认页一致性报告、caveat 预览、DecisionLedger 时间线、问题卡"为什么问/各选项改什么"。
4. 账本修复：调用树 token 口径统一、`envFingerprint` 落库、`errorKind` 结构化。
5. 旧章程兼容与迁移；全量回归/场景测试。

---

## 6. 验证计划（用真实事故做回归）

**单元/集成测试（新增/扩展）**：

1. **冻结冲突**：构造"任务要求收紧冻结棘轮测试常量"的章程 → 一致性编译器拒绝并给出改用 metric/声明 mutable 的建议；构造 metric 检查 → 拆小代码后自动绿，零 tamper 问题。
2. **checkChange 保字段**：带 `requirements/acceptance/acceptanceFiles/verificationInputs` 的章程应用 `checkChange` 后字段完整、快照重算、bundle 不丢。
3. **tamper 原子 amendment**：accept 后一次生效，下一轮不再问刷新快照；同文件重复修改触发去重/上限；执行者提示词含 frozen/editable 列表。
4. **预检**：PATH 缺 node（模拟 exit 127）→ 阻断自动确认并给出修复动作；vitest JSON 写文件 → 适配器读文件通过；`npm run format:check` 不被拒；`format C:` 被拒；裸 `--changed` 被拒/改写。
5. **基线策略**：全仓 format 基线红 + `waive_baseline` → 阶段门不因它红，报告有 caveat；未豁免的 keep-green 红 → 阻断。
6. **变异策略**：structural/metric/regression 不产生 `mutation_weak` 问题；`mutation_dirty` 自动清理重试，不重复提问；acceptance 弱检查按策略处理。
7. **问题效果注册表**：枚举所有生成点与 `QUESTION_EFFECTS`，无缺失 handler；重复指纹不新建问题；执行者提问与宿主 tamper 合并。
8. **审计契约**：`not_met` 无 `acceptanceId/constraintId/checkId` 被拒；brief 独有标准不能作为 not_met 依据；审计漏项走 `amendmentProposal`。
9. **接续**：`nextSteps` 含"无/无需继续"被过滤；目标不嵌套；命中 frozen 路径不自动建任务；`rootGoalId` 正确继承。
10. **起草**：非法 JSON/超时/部分输出 → `submit_charter` 修复成功；失败保持可重试，不出现"章程缺失"内部错误。
11. **可观测性**：调用树 token 统计只取叶子/尝试节点；token 口径与章程预算一致。
12. **旧章程兼容**：无新字段旧章程可读可跑，报告标降级 caveat。

**真实/回放验证**：用本次 8 次运行的章程与问题记录做离线回放，断言每类历史问题在新编译器/预检/策略下被提前拦截或自动解决；再跑 2–3 个真实任务（含一个"修改仓库测试/棘轮"任务、一个"拆模块降行数"任务），统计：

- 每运行阻塞问题数（目标：确定性冲突 0 张；仅保留真正价值/风险判断）；
- 无人值守完成率（从创建到 done 无人回答仍能推进的阶段比例）；
- 预检拦截率（环境/协议/冻结冲突在确认前发现的比例）；
- 重复问题数 = 0；问题平均等待时间显著下降；
- 假绿/弱判据 caveat 如实进入报告。

---

## 7. 风险与边界

- **不要把"自动处理"变成"自动放宽考卷"**：`acceptance` bundle（宿主新写的验收测试/脚本）保持绝对不可变；`review-on-change` 只适用于仓库自带回归测试/守卫，且改动必须进报告并由审计/人复核；`accept` tamper 只能是显式 amendment（记录 actor/scope/reason），不能静默。
- **兼容旧数据**：旧章程/旧 run 不重写历史；旧 `auto_frozen` 继续可读；新字段可选、按启发式推断并标 caveat；迁移脚本幂等。
- **预检成本**：基线本来就要跑，预检复用同一次运行；额外成本主要是工具链探测与 reporter 适配，可缓存。
- **工具链解析安全**：只探测已知版本管理器/登录 shell 的 PATH，不执行工作区脚本；环境指纹落库便于复现。
- **Windows 特性**：Git Bash、CRLF、fnm、`> nul` 残留、进程树 kill 已在代码中有处理，升级时保持并补预检。
- **审计者能力边界**：结构化约束不应把审计者变成橡皮图章；`reviewOnly`/`amendmentProposal`/`needs_human` 保留其发现新问题的通道，但必须显式、可追踪、由人确认后才能变成新判据。
- **链式自动化**：默认关闭自动接续/自动确认更安全；开启时也必须过一致性 + 预检；`chainDepth` 上限与成本熔断。

---

## 8. 证据索引

**数据库（`data/app.db`）**
- 运行：`auto_ead0ff32b37f`、`auto_b6baada1f62b`、`auto_de2dd8b832ab`、`auto_73c20641ad69`、`auto_e2792eb26b10`、`auto_4ba4e119bab3`、`auto_ce3f9cd40f07`、`auto_4100354bc7d7`
- 关键问题卡：
  - ead0ff：`aq_0bdb3e2d3e3f`（audit_exhausted M3）、`aq_80291ad76a6e`（confirm_milestone M4）、`aq_5e310cbd58d7`（mutation_weak C8）
  - b6baada：`aq_33c485385229` / `aq_ba8869e50d35` / `aq_d5ec5399d3fa`（C2 `--changed`）、`aq_e9ff394d3d6b` / `aq_4cee6dd602eb`（C3/格式化）、`aq_628ca995440f`（audit_needs_human 授权证据）、`aq_99e0947a0387`（mutation_weak C4/C5）
  - e2792eb：`aq_df68dc93879b`（node/npx PATH）、`aq_1f25ad6eeee5`（stagnant）、`aq_1c4d01cd6c1d`（delivery_blocked 空 git bundle）
  - 4ba4e119：`aq_7a0b541a12bc`（C7 阈值语义）、`aq_d123159af44d`（mutation_weak C2）
  - ce3f9cd：`aq_a5d36d9257b5`、`aq_e98adf4231d2`、`aq_d1727b67cd9a`、`aq_d50c39b3a5fa`、`aq_82967daa0ede`、`aq_c0bc55c2fe9b`、`aq_e6642149bed9`、`aq_5ddfca7c803f`、`aq_79fd955afad0`
  - 4100354：`aq_845769b5fcea`、`aq_685421c78762`
- 事件：`charter_confirmed`（4）、`tamper_accepted`（4）、`artifact_built`（3）、`delivery_verified`（3）、`apply_requested`（3）、`applied`（3）、`apply_rolled_back`（1）、`delivery_artifact_failed`（1）
- 设置：`app_settings.data_json.auto` 中 `autoConfirmCharter=true`、`autoApply=true`、`autoNextTask=true`、`cleanupAfterApply=true`

**代码位置（当前实现）**
- `apps/server/src/modules/auto/pure/charter.ts:270-404`（`validateCharter` 字段白名单）、`:407-420`（`applyCheckChange`）
- `apps/server/src/modules/auto/pure/layers.ts:177-197`（`validateAutoCharter` + `validateAcceptance`）
- `apps/server/src/modules/auto/pure/acceptance.ts:18`（默认 `productionRoots`）、`:123+`（`validateAcceptance`）
- `apps/server/src/modules/auto/pure/prompts.ts:153-223`（起草提示词）、`:247-319`（执行者提示词，未列 frozen/editable 路径）、`:340-397`（审计提示词）
- `apps/server/src/modules/auto/pure/decide.ts:32-48`（无改善判定）、`:102-117`（预算检查）
- `apps/server/src/modules/auto/io/loop.ts:798-851`（tamper/closure 问题卡）、`:1187-1217`（stagnant）、`:1418-1445`（先提交后检查 + tamper 失败）、`:1636-1677`（audit_exhausted / needs_human）、`:1724-1781`（completeMilestone）、`:2274-2381`（变异反证、mutation_dirty/weak）、`:595-644`（createQuestion/askAndPause）、`:883-1041`（runDraft）、`:1044-1097`（prepare/基线）
- `apps/server/src/modules/auto/io/acceptance.ts:158-245`（`snapshotAcceptance`）、`:278-356`（`inspectAcceptanceTree` tamper/closure）
- `apps/server/src/modules/auto/io/checks.ts:53-55`（`buildCheckEnv` 继承进程 env）、`:84-147`（`execCheckCommand`）
- `apps/server/src/modules/auto/io/mutation.ts:158-220`（`proveCheck`）
- `apps/server/src/modules/auto/service.ts:998-1168`（`answerQuestion` / `applyQuestionEffects`）、`:518-538`（`maybeChainNextRun`）、`:304-321`（自动确认/自动应用入口）、`:914-951`（`confirm`）
- `apps/server/src/modules/auto/pure/check-screen.ts:13-32`（命令筛选；`format` 规则当前已修）
- `packages/protocol/src/index.ts:1640-1646`（`deriveAutoNextGoal`）

---

## 9. 实施记录（2026-12-21，第一轮结构性改造）

本轮已直接落地的代码改造（保持高内聚：纯函数校验/分类在 `pure/`，IO 副作用在 `io/`，服务编排在 `service.ts`）：

### 9.1 已实现

1. **单一完整校验器 + 一致性编译器**
   - 新增 `pure/consistency.ts`：`lintCharterConsistency` 在起草/确认/编辑/`checkChange` 时统一拦截：① brief/constraint/requirement/acceptance 要求修改冻结检查输入；② `acceptanceFiles` 中把冻结常量与实测值做等值断言的"棘轮考卷"；③ structural/metric 检查声明 `mutationPolicy:"required"`；④ `pipeline.review:"skip"` 与 `reviewOnly` 验收项冲突。
   - `validateCharter` 不再丢弃 `requirements / acceptance / acceptanceFiles / verificationInputs / productionRoots / milestone.acceptance`；新增 `applyCheckChangeValidated`（`pure/layers.ts`），`service.ts` 与 `loop.ts` 全部改走完整校验，修复 `checkChange` 静默剥掉验收追踪的 bug。
   - 起草失败反馈自动包含一致性错误（`extractLayerOutput` → `validateAutoCharter`）。

2. **检查角色与策略（`pure/check-kind.ts` + 协议扩展）**
   - `AutoCheck` 新增可选字段：`kind`（acceptance/regression/structural/metric）、`baselinePolicy`、`mutationPolicy`、`freeze`、`metric`（`file-lines` / `glob-lines` 一等宿主度量）。
   - 结构检查（typecheck/lint/format/build/docs/ratchet/guard 脚本）自动按 `keep-green` 基线策略 + `mutationPolicy:"skip"`；baseline 已绿的结构化回归检查跳过变异反证；metric/expect 跳过反证。变异反证只保留给行为验收检查。
   - `io/checks.ts` 新增无 shell 的 metric 执行器（`file-lines`、`glob-lines`），度量目标不进冻结集合。

3. **运行前预检（`pure/preflight.ts` + `io/loop.ts`）**
   - 基线结果分类：`env_unavailable`（exit 127 / command not found）、`denied`、`protocol_error`（无 JSON/断言标记）、`zero_tests`、`timeout`、`error`、`baseline_red`（keep-green 检查基线红）、`unexpected_green`（警告）。
   - `prepare` 只建影子；`runBaselineAndPreflight` 在任何执行迭代前运行基线并分类。阻断项产生**一张汇总预检问题卡**（`retry` / `waive` / `stop`），`autoConfirmCharter` 也必须先通过此门（不再带病烧迭代）。
   - 人类 `waive` 写入 `auto_events(preflight_waived)`，并在阶段门、done、clean room、assurance caveat 中一致豁免（`waivedChecks`）。
   - `execCheckCommand` 使用 `applyGlobalExecEnv(buildCheckEnv())`，保证运行 App 的 Node 目录（fnm/nvm/桌面快捷方式）总在检查 PATH 上；修复 `node`/`npm`/`npx` exit 127。
   - 检查 runner 支持 vitest JSON reporter 写到常见输出文件（`.vitest/json/output.json` 等）时自动回退读取。
   - `screenCheckCommand` 静态拒绝裸 `--changed`（允许 `--changed=<基线提交>`），与"先提交后检查"的流程语义一致。

4. **问题卡治理（`pure/questions.ts` + `io/loop.ts` + `service.ts`）**
   - 新增 `QUESTION_EFFECTS` 单一注册表（tamper/closure/stagnant/error/audit_exhausted/audit_needs_human/confirm_milestone/mutation_dirty/mutation_weak/preflight/final_checks/delivery_blocked）；`createQuestion` 强制校验所有宿主选项都有已注册 effect，`applyQuestionEffects` 按 effect 分派，杜绝"选项与效果漂移"。
   - 问题指纹去重：同一 run 内相同 `(kind, scope)` 的未答问题复用，不重复创建（执行者 raise_question 与宿主 tamper 同轮冲突不再双卡）。
   - `tamper` 首次出现由宿主自动还原（`restoreFrozenFilesFromHost`）+ 提交还原 + 写 `tamper_auto_restored` 事件 + 给下一轮执行者留言，不弹问题；同一文件重复 tamper 才问一次。`accept` 走 `acceptTamperedFilesFromShadow` 原子更新 bundle/frozen 行 + `charterRev+1` + `tamper_accepted` 事件，一次生效，不再出现"接受后还要再答刷新快照"。
   - `mutation_dirty`：宿主在影子内 `git reset --hard HEAD` 后重试一次；仍脏则记 `mutation_dirty_skipped` 事件并继续交付/报告，不再循环问人。
   - `final_checks` 等原先缺失 effect 的宿主问题已补齐。

5. **提示词与审计契约**
   - 起草提示词新增冻结/可改路径规则、metric 检查用法、禁止棘轮测试进 `acceptanceFiles`、检查角色与基线语义、完成定义必须落到 acceptance 项；输出示例增加 metric 检查。
   - 执行者提示词显式列出宿主 `frozenPaths`（bundle + 冻结闭包），并提示只能通过 `raise_question(checkChange)` 请求修改；闭包迭代提示同样携带。
   - 审计提示词列出本阶段验收项，`not_met` 的 concern 必须填 `acceptanceId` 或引用已登记检查/约束；`AutoAuditConcern.acceptanceId` 协议字段 + 宿主校验（有验收项的章程）已实现。
   - `raise_question` 的 `checkChange` JSON schema 补齐 kind/policy/freeze/metric/assertions 字段。

6. **链式接续止血（`protocol` + `service.ts`）**
   - `sanitizeAutoNextSteps` 过滤"无/无需/暂无/已全部完成/验收全部达成"等非任务项并去重；`stripAutoChainWrapper` 去掉嵌套「接续『接续『…』』」，只保留根目标；`deriveAutoNextGoal` 不再产生空壳目标。
   - `maybeChainNextRun` 在创建下一个任务前检查 nextSteps 是否要求修改父任务冻结路径，或"调低棘轮常量"而父任务冻结集合里有测试文件；冲突时写 `auto_next_task_skipped` 事件并停止自动接续。

7. **UI 标签**：`preflight` / `delivery_blocked` 暂停原因已加入 `AutoRunsView` 与 `auto-alerts`。

### 9.2 第二轮（2026-12-21 续）

1. **统一执行计划 `pure/execution-plan.ts`**
   - `compileExecutionPlan(charter, waivedCheckIds)` 把声明式章程编译成 loop 唯一解释的计划：阶段门检查（去豁免）、done 检查、clean room 复验检查（done + 验收项引用的检查，不再把纯信息/阶段内检查带入交付门）、`reviewRequired` / `finalReviewRequired`（由 pipeline skip 推导）、阶段 `mode` / `writePaths`。
   - `loop.ts` 的 `needsAudit`、执行/审计检查列表、`doneChecksSpec`、clean room、assurance 的 `doneChecksOk` / `regressionChecksOk` / mutation 必证集合、终局审计检查全部改为读计划，不再各处分头过滤豁免/校验。
   - `runCleanRoomVerification` 新增 `checkIds` 显式门禁集合（修复"clean room 跑全部 charter.checks，非门禁检查失败也阻断交付"的旧行为）。

2. **阶段写入范围宿主强制（`mode:"readonly"` / `writePaths`）**
   - `AutoMilestone` 协议与 `validateCharter` 新增 `mode`（readonly/write）、`writePaths`（file / dir/ / glob；禁止绝对路径/`..`；readonly 不得带 writePaths）。
   - 执行迭代提交后，宿主比较 `preIterHead..HEAD` 改动并调用 `stageWriteViolations`；越界改动由 `revertOutOfScopeChanges` 还原（含新增文件 `git rm --cached` + 删除）并提交还原，迭代记 failed、错误写明"只读阶段/ writePaths 之外"，下一轮执行者带错误继续；不靠审计事后发现，不弹问题。
   - 起草提示词补充 mode/writePaths 规则与示例。

3. **工具化章程提交 `submit_charter`**
   - `tools-plugin.ts` 为 draft 角色注册 `submit_charter` 工具；`AutoToolHandlers.submitCharter` 由 `runDraft` 提供：调用 `validateAutoCharter`（schema + acceptance + 一致性编译器）即时校验，失败把逐条错误返回给模型在同一会话内修正，通过则记录完整章程。
   - `AutoLayerRuntime` 新增 `getCapturedOutput`：会话内已通过工具提交的章程无需再输出文本 JSON；保留原 JSON 文本解析作为回退。
   - 起草提示词更新：优先用 `submit_charter` 工具提交，工具不可用再输出 JSON。

4. **停滞归因与审计耗尽上下文**
   - `stagnant` 触发前先对最近失败结果做 `classifyPreflight` 归因：环境/协议/拒绝/0 用例/keep-green 基线类问题 → 生成预检式问题卡（retry / waive / stop），不再给执行者无法解决的"继续迭代/停止"；普通无进展才走 stagnant。
   - `audit_exhausted` 问题卡附未满足验收项、结构化审计意见与 `acceptanceId`，选项改为"继续迭代（携带审计意见并重置计数）"；meta 记录 `unmetAcceptance` / `concerns`。

5. **可观测性小修**：`auto_checks_meta.env_fingerprint_json` 写入真实依赖环境指纹（不再恒为 `{}`）。

### 9.3 第三轮（2026-12-21 续）

1. **DecisionLedger 投影与全角色可见**
   - 新增 `pure/decisions.ts`：`projectDecisions(events)` 把 append-only `auto_events` 投影成类型化决定（`waiver / tamper_accept / restore / charter_amend / check_change / milestone_accept`，含 actor/scope/charterRev），`formatDecisionsForPrompt` 生成提示词行。
   - 执行者、收口迭代、阶段审计、终局审计提示词统一注入「已生效的人工决定（DecisionLedger，权威）」，不再依赖 handover 自述或截断问答摘要判断授权/豁免。
   - 补齐事件：`charter_check_changed`（checkChange 生效）、`milestone_accepted`（人工接受阶段）、`charter_amended_by_audit`（采纳审计修订）；`tamper_accepted`/`preflight_waived`/`tamper_auto_restored` 已有。

2. **审计结构化修订建议 + 一键采纳**
   - 协议 `AutoAuditResult` 新增 `suggestedCheckChanges?: AutoCheck[]` 与 `constraintsAdd?: string[]`；`parseAuditResult`/`parseReviewVerdict` 解析保留；审计提示词说明何时输出，并给出 `needs_human` 示例。
   - `loop.ts` 新增 `buildAuditAmendment(charter, verdict)`：对每条建议跑 `applyCheckChangeValidated`（完整校验 + 一致性编译器），只保留合法替换检查与去重后不超限的新约束；`audit_exhausted` 与 `audit_needs_human` 问题卡在存在有效建议时增加 `apply_amendment` 选项，meta 带 `amendment`。
   - `pure/questions.ts` 注册 `apply_amendment → apply_audit_amendment`；`service.applyQuestionEffects` 原子执行：依次应用检查替换 + 追加约束 → 完整 `validateAutoCharter` → `snapshotAcceptance` 重算快照 → `supersedeDeliveries` + `ensureMilestones` + `charterRev+1` + `charter_amended_by_audit` 事件 → 重置本阶段审计计数后继续迭代；快照失败写 `charter_amendment_failed` 事件不落库。

3. **可观测性**
   - `pure/decide.ts` 新增 `leafTokenTotals`：调用树 token 只统计叶子/尝试节点（父子行携带同一份 usage，整树求和会双倍计数）。
   - 新增 `classifyAutoError` 错误粗分类（env/tamper/timeout/budget/scope/protocol/model/git/unknown）；`handleStepError` 写 `step_error_classified` 事件带 `errorKind`。

### 9.4 第四轮（2026-12-21 续）

1. **ExecutionPlan 升级为可解释 IR**
   - `AutoExecutionPlan` 增加 `version`、`checks`（每个非豁免检查的解析结果：`kind / baselinePolicy / mutationPolicy / freeze / inDone / inCleanRoom / stages / acceptanceRefs`）、`budget`、`planHash`。
   - `loop.ts` 的 mutation 必证过滤改为读 `plan.checks[id].mutationPolicy`（叠加运行时 baseline 跳过回归守卫）；`preflight_passed` 事件记录 `planHash`，便于事件/提示词/报告对齐同一份计划。

2. **errorKind 结构化落库与展示**
   - DB schema v7：`auto_iterations.error_kind`；`store.insertIteration/saveIteration` 自动用 `classifyAutoError` 归类写入（有 error 时必有 kind，清空 error 时清空 kind）。
   - 协议 `AutoIterationView.errorKind`；运行时间线 UI 在错误前显示 `[errorKind]`。
   - `buildReport` 增加失败/中止迭代按 errorKind 汇总的 advisory。

3. **调用树 token 叶子口径接入报告**
   - `AutoReport.cost.invocationTokens`：`buildReport` 对所有迭代的 invocations 用 `leafTokenTotals` 求和（只算叶子/尝试节点，避免父子行双算）。

4. **旧章程回放脚本**
   - 新增只读脚本 `scripts/auto-replay-legacy.ts`：读取 `data/app.db` 的 `auto_runs.charter_json / baseline_json`，用当前 `validateAutoCharter`、`lintCharterConsistency`、`compileExecutionPlan`、`classifyPreflight` 回放。
   - 实跑结果：8 个 run 中 3 个旧式章程（无 requirements/acceptance）仍可通过校验；5 个有效；**`auto_ce3f9cd40f07` 与 `auto_4100354bc7d7` 被一致性编译器准确拦下**（前者 goal 要求修改冻结的 `plugin-split.test.ts` + 棘轮验收工件；后者棘轮验收工件）；4 个历史运行在预检阶段会被 env/protocol/denied/zero_tests/baseline_red 拦下（正是本次升级要避免的带病开跑）。

### 9.5 第五轮（2026-12-21 续）

1. **metric 检查默认基线策略修正**
   - `baselinePolicyOf(metric)` 默认改为 `red-to-green`（度量通常是"把行数/数量压到阈值内"的改进目标，基线失败是预期；需要回归守卫语义时显式声明 `baselinePolicy:"keep-green"`）。这消除了"拆模块降行数"类任务在预检阶段被误判为 keep-green 基线红的陷阱。

2. **端到端验证（零确定性阻塞问题）**
   - 新增 loop 集成测试「metric ratchet 任务」：章程只用宿主 `metric`（`file-lines impl.mjs le 1`），执行者改一行实现后一次通过，**全程 0 张问题卡**、final check 通过、run done——证明"降行数/收紧棘轮"不再需要修改冻结测试或弹 tamper 问题。
   - 新增 loop 集成测试「writePaths 越界自动还原」：执行者顺手改 `README.md`，宿主自动还原该文件、迭代记 failed 且 `errorKind:"scope"`，下一轮只改允许文件后完成。
   - 修复 `classifyAutoError` 中 `PATH` 误匹配 `writePaths` 的问题（改用 `\bPATH\b`）。

3. **报告/UI 展示**
   - 报告头部成本行新增「调用树叶子 输入/输出」展示（来自 `cost.invocationTokens`，只算叶子/尝试节点）。
   - 迭代错误行已展示 `[errorKind]` 前缀；`buildReport` advisory 已按 errorKind 汇总失败/中止迭代。

### 9.6 第六轮（2026-12-21 续）

1. **章程 v3 规范化拆分（`pure/charter-v3.ts`）**
   - `toCharterV3(charter)` / `fromCharterV3(v3)` 无损投影，显式拆分：
     - `contract`：goal / constraints / budget / reviewPolicy（`askMilestones`）
     - `plan`：阶段（brief 仅上下文、mode、writePaths、review、checks、acceptance）
     - `verification`：requirements / checks / done / acceptanceFiles / verificationInputs / productionRoots
   - 存储仍兼容 v1 JSON；v3 作为类型化视图供报告/UI/后续迁移使用；测试覆盖拆分字段与往返校验。

2. **DecisionLedger 成为 API 视图**
   - 协议新增 `AutoDecisionView`，`AutoRunDetail.decisions` 返回 `projectDecisions(events)` 的类型化决定列表（waiver / tamper_accept / restore / charter_amend / check_change / milestone_accept）。

3. **ExecutionPlan 条件门禁与预算统一**
   - 新增 `PlannedGate`（`stage_review` / `done_checks` / `mutation_proof` / `clean_room` / `final_audit`，含 `required` 与 `reason`），由 `compileExecutionPlan` 推导并计入 `planHash`。
   - 新增 `evaluatePlanBudget(plan, usage)`：loop 的预算熔断改为从编译计划读取 budget（单一预算源），不再直接读 `charter.budget`。

4. **真实事故回放测试**
   - 新增「frozen-ratchet incident replay」测试：历史 `ce3f9cd` 风格的「修改冻结 `plugin-split.test.ts` 的 ENTRY_MAX + 棘轮验收工件」章程被 `validateAutoCharter` 同时报出冻结冲突与棘轮冲突；修复版（宿主 `metric: file-lines` + `writePaths`）校验通过、计划解析为 `kind:"metric", baselinePolicy:"red-to-green", mutationPolicy:"skip"`、基线失败通过预检——证明该类事故现在在起草/确认阶段就被拦下或改写成可自动执行形态。

### 9.7 第七轮（2026-12-21 续，可选增强）

1. **v3 章程成为一等输入/API/存储格式**
   - 协议新增 `AutoCharterV3`（`AutoCharterV3Contract` / `AutoCharterV3PlanMilestone` / `AutoCharterV3Verification`）与 `AutoRunDetail.charterV3`。
   - `validateAutoCharter` 直接接受 v3 输入（`isCharterV3` → `fromCharterV3` 无损转 v1 校验），因此起草/确认/编辑/`checkChange`/PATCH 接口均可提交 v3。
   - `AutoStore.charterOf` 同时读取 v1/v3 存储（v3 自动归一化回内部 v1 结构），`AutoService.getDetail` 始终返回 `charterV3` 视图。
   - 新增只读/可写迁移脚本 `scripts/migrate-charter-v3.ts`（默认 dry-run，`--apply` 写回 `charter_json`；被一致性编译器拦截的旧章程跳过并报告）。在 `data/app.db` 上 dry-run：5 个可迁移、2 个被拦（ce3f9cd / 4100354）、2 个无章程。
   - Web 章程编辑器新增「切换 v3 分区格式 / 切换 v1 精简格式」开关（`apps/web/src/features/auto/charter-v3.ts`），可直接按 contract / plan / verification 分区编辑并保存（服务端按 v3 校验）。

2. **DecisionLedger 独立表**
   - DB schema **v8** 新增 `auto_decisions` 表（id/run_id/at/actor/kind/type/summary/scope_json/charter_rev + 索引）。
   - `appendAutoEvent` 对决策类事件自动投影并 upsert 到 `auto_decisions`；`AutoService.init` 启动时从历史 `auto_events` 幂等回填。
   - `AutoStore.listDecisions(runId)` 供详情/API 使用；`getDetail` 优先读表、为空时回退投影。
   - 测试覆盖：v3 直接校验通过、`charterV3` 视图、`decisions` 表与详情视图（审计修订后出现 `charter_amend` 记录）。

### 9.8 第八轮（2026-12-21 续，可选收尾）

1. **UI DecisionLedger 时间线**：`AutoRunsView` 运行详情新增可折叠「人工决定记录（DecisionLedger）」区块，按 `kind` 徽标 + summary + charterRev + actor/时间展示 `detail.decisions`。
2. **迁移与升级在真实数据副本上验证（不触碰运行中的 live DB）**
   - 复制 `data/app.db*` 到临时目录，执行 `applySchema`：`user_version` 6 → 8，`auto_iterations.error_kind` 与 `auto_decisions` 表均创建成功。
   - 对副本执行 `migrate-charter-v3.ts --apply`：5 个合法章程迁移为 v3，2 个被一致性编译器拦截（`ce3f9cd` / `4100354`）保持原样，2 个无章程跳过。
   - 迁移后再跑 `auto-replay-legacy.ts`：5 个 valid、2 个 blocked、legacy=3；证明 v3 存储可被正常读取、校验与编译。
   - **live `data/app.db` 未写入**：当前运行中的 App 进程是改造前启动的旧代码，直接写入 v3 存储会被旧代码误读；需重启服务（自动迁移 schema 到 v8）后再人工确认执行 `npx tsx scripts/migrate-charter-v3.ts data/app.db --apply`。
3. **验证补充**：Web `vitest run apps/web/src/features/auto` 4/4 通过；`vite build --config apps/web/vite.config.ts` 构建成功（仅既有 chunk 体积提示）；loop 测试补充 v3 作为存储格式重写 `charter_json` 后仍可正常读取/详情返回 `charterV3`。

### 9.9 验证

- `tsc -p tsconfig.json --noEmit`：通过。
- `vitest run apps/server/src/modules/auto`：**14 个测试文件、169/169 通过**（新增 `pure/consistency.test.ts`、`pure/execution-plan.test.ts`；扩展 `io/checks.test.ts` 的 metric 与 JSON 文件回退、`io/loop.test.ts` 的 tamper 自动还原/重复 tamper 提问/预检阻断与豁免/`submit_charter` 工具起草/readonly 阶段自动还原/审计修订一键采纳/metric 棘轮零问题完成/writePaths 越界自动还原）。
- 全仓 `vitest run`：520/521 通过；唯一失败为 `delivery-bundle.test.ts` 在并行高负载下 5s 超时，单独重跑 5/5 通过（与本次改动无关的既有超时敏感用例）。

### 9.10 仍待后续迭代

- 重启 App 服务后：确认 schema 自动迁移到 v8；按需人工确认执行 `migrate-charter-v3.ts --apply`。
- 真实模型任务复跑（改冻结棘轮 / 拆模块降行数两类）做线上验收；如发现新矛盾按“编译期拦截 > 宿主自愈 > 策略化提问”顺序继续收敛。
