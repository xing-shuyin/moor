# 可切换提示词配置（参考 Claude Code）+ 上下文策略

- 日期：2026-12-16
- 状态：已实现
- 涉及层：protocol / server / web / docs

## 1. 背景与目标

App 原先只有单一的系统提示词（`settings.systemPrompt`）和全局额外提示词，无法像 Claude Code 那样在多种提示风格（默认 / 极简 / 讲解 / 学习 / 主动）之间切换，也没有把上下文压缩、上下文注入策略暴露为配置。参考本地 Claude Code（`@anthropic-ai/claude-code` 二进制内嵌源码的提示词结构、output styles 与上下文策略）实现：

1. 一套可切换、可复制/自定义/重置的**提示词配置（Prompt Profiles）**；
2. 每套配置携带自己的**上下文策略**，并真正接入主对话与子代理运行时。

## 2. 不做什么（范围边界）

- 不改变引擎八端口与转录事实源架构；不新增外部依赖。
- 不直接复制 Claude Code 的完整提示词文本；参考其分段结构、输出风格与上下文策略思路，写成适配 App 工具名（`read/write/edit/ls/grep/find/bash/todo_write/...`）与安全审批边界的新提示词。
- 额外提示词保持全局共用（不按配置拆分），避免迁移复杂化。

## 3. 方案

- **协议**（`packages/protocol/src/index.ts`）
  - `PromptContextStrategy { autoCompact, compactThreshold, keepRecentMessages, compactInstructions, microcompact, keepRecentToolResults, toolResultMaxChars, includeContextFiles, contextFilesMaxChars, includeMemory, includeSkills }`。
  - `PromptProfile { id, name, description, builtin?, systemPrompt, context }`。
  - `SettingsView` 增加 `promptProfiles / activePromptProfileId / defaultPromptProfiles`；`SettingsPatchInput` 增加 `promptProfiles / activePromptProfileId`（移除旧 `systemPrompt`）；`PromptProfileInput` / `PromptContextStrategyInput` 校验范围；`PromptPreview` 增加 `profileId / profileName`。
- **内置配置**（`apps/server/src/modules/prompts/profiles.ts`）
  - `builtin:app`（App 默认）、`builtin:claude-code`（Claude Code 分段结构）、`builtin:concise`、`builtin:explanatory`、`builtin:learning`、`builtin:proactive`，各有默认提示词与上下文策略（压缩阈值 0.8–0.85、保留 4–6 条、压缩摘要指令）。
  - `normalizePromptProfiles` 始终补齐内置配置并合并用户覆盖；`resolveActivePromptProfile` 解析当前配置。
- **设置持久化**（`settings/service.ts`）
  - `StoredSettings` 以 `promptProfiles + activePromptProfileId` 取代 `systemPrompt`；读取旧 `settings.json` 时把非空 `systemPrompt` 迁移为 `pf_legacy`「我的配置」并设为当前。
- **提示词组装**（`prompts/assemble.ts`）
  - 基础段取当前配置的 `systemPrompt`（空则回落 `DEFAULT_SYSTEM_PROMPT`）；`includeContextFiles` / `includeSkills` 控制项目上下文与技能段是否进入提示词。
- **上下文策略接入引擎**
  - 主对话 `chat/runtime.ts` 与子代理 `subagents/service.ts` 在每轮按当前配置：
    - `includeMemory` 控制是否注入 `MemoryService.sections()`；
    - `createCompactorPlugin({ keepRecent, softCapRatio })` 使用配置的保留条数与阈值；
    - `AgentSession` 传入 `autoCompactOnOverflow: autoCompact` 与 `getContextSettings`（按模型 `contextWindow × compactThreshold` 计算 `softCapTokens`，并传递 `compactInstructions` 作为压缩摘要附加指令）；
    - 新增引擎 `runtime/context-policy.ts`（`applyContextPolicy` + `createContextPolicyPlugin`），挂到 `context:messages` waterfall，仅变换发给模型的请求消息、不改转录：`microcompact` 时把早于最近 `keepRecentToolResults` 条的非错误工具结果替换为占位文本（错误结果始终保留）；`toolResultMaxChars > 0` 时对超大工具结果做首尾截断并标注省略字符数。主对话与子代理都注册该插件；
    - `contextFilesMaxChars` 在 `buildPromptSections` 中限制注入的上下文文件总字符数（超出部分截断并注明省略文件）。
  - 预览接口同样按当前配置过滤 memory 并返回配置名。
- **前端**
  - `SettingsModal.tsx`：状态与自动保存 payload 改为 `promptProfiles / activePromptProfileId`（对名称、阈值、保留条数做范围收敛，避免编辑中间态导致保存失败）。
  - `PromptsPanel.tsx`：顶部配置芯片栏（切换、复制为新配置、自定义改名/删除、内置恢复默认、已修改圆点）；「主要」页系统提示词与上下文策略行支持编辑/恢复；新增「上下文策略」子标签，分四组：自动压缩（开关、阈值 %、保留消息数）、工具输出与微压缩（Microcompact 开关、保留最近工具结果数、单条工具结果字符上限）、上下文注入（项目上下文文件开关、上下文文件总字符上限、长期记忆、技能清单）、压缩摘要指令；「完整预览」显示配置名。
  - `styles/18-settings.css`：配置芯片与上下文策略卡片样式（仅使用主题 token）。
- **文档**：README 提示词段说明更新；本设计文档留档。

## 4. 备选方案与取舍

- 只做多个静态提示词下拉框：无法自定义，采用可复制/删除/恢复的完整配置模型。
- 把额外提示词也按配置隔离：会让现有额外提示词在切换配置后“消失”，改为全局共用。
- 用本地存储保存当前配置：服务端设置文件是事实源（自动保存/跨浏览器一致），采用 `settings.json` 持久化。

## 5. 风险与边界情况

- 旧数据迁移：仅有 `systemPrompt` 的配置自动生成自定义配置并设为当前；无旧数据时默认使用 `builtin:app`，保持原行为。
- Zod 校验：编辑过程中清空名称/非法数字时前端先做兜底（名称回落「未命名配置」、阈值 0.1–0.95、保留 0–50），服务端再归一化。
- 关闭自动压缩后仍保留溢出触发的压缩重试关闭（`autoCompactOnOverflow: false`），即完全依赖模型上下文上限报错，不主动压缩；用户可随时在「上下文策略」重新开启。
- 内置配置被用户修改后保存在 settings 中，但内置 ID 与内置名称/描述保留结构；「恢复内置默认」还原提示词与上下文策略。

## 6. 验证计划

`npm run typecheck`、`npm test`（新增 SettingsService 配置迁移/切换/保存测试、buildPromptSections 配置与策略开关测试）、`npm run build`；重启后端后 GET `/api/settings` 验证返回 6 套内置配置。

## 7. 实施记录（实现后补充）

已按方案实现（迭代补充：microcompact 清理旧工具结果、单条工具结果字符上限、上下文文件总字符上限与 `context:messages` 上下文策略插件）；后端已重启加载新接口，设置页可直接切换配置。新增测试：`apps/server/src/modules/settings/service.test.ts`、`packages/engine/src/runtime/context-policy.test.ts`、补充 `apps/server/src/modules/prompts/assemble.test.ts`。
