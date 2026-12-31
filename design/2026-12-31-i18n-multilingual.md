# 多语言支持（内置中英 + 系统语言自动识别 + 社区语言包插件 + 后端可见文案治理）

- 日期：2026-12-31
- 状态：已实现（内置中英 3500+ 键全量抽取、纯 JSON 语言包插件与 SDK、真机 E2E 验证通过）
- 涉及层：protocol / 新增 `packages/i18n` / server / web / plugin-sdk / plugins / docs

> 范围声明：**本文只处理用户能看到的东西**（界面 DOM、toast、弹窗、系统通知、插件自绘 UI、发往外部渠道的消息、用户会读的报告/摘要）。给模型看的系统提示词、工具描述、guideline、`aiLanguage` 等不在此文范围，另立设计。

## 1. 背景与目标

当前 `apps/web` 全部界面文案硬编码中文，没有语言设置、消息目录或翻译接口；`apps/server` 232 个非测试文件里 122 个含中文，但大部分是注释、日志和模型侧文本，真正直接给用户看的中文散落在错误响应、状态说明、通知摘要、报告模板中。插件系统目前只能让插件自绘 UI 自行处理语言，不能贡献或翻译宿主界面。

目标：

1. **内置只维护中文 + 英文两套**：仓库只维护 `zh-CN` 与 `en`；其它任何语言（包括繁体中文、日语、法语等）**全部由用户/社区语言包插件提供**，不随应用发版。
2. **默认跟随系统语言**：默认设置 `"system"`；系统语言任意一项以 `zh` 开头（`zh` / `zh-CN` / `zh-TW` / `zh-Hans` / `zh-Hant`…）→ 用 `zh-CN`；**非中文一律直接用 `en`**。用户可显式选择「简体中文 / English / 跟随系统」或已安装的语言包。
3. **界面语言热切换**：设置里切换语言立即生效、无需刷新；现有中文文案逐字不变。
4. **工业级消息格式**：采用标准 **ICU MessageFormat**，完整支持插值、`plural` / `select` / `selectordinal`、富文本标签、`#` 占位符以及 `Intl` 数字/日期/相对时间格式化；语言包格式与翻译平台/工具链标准一致。
5. **类型安全**：以 `zh-CN` 目录为唯一键真源推导 `MessageKey`；`en` 与 `zh-CN` 同为编译期校验（缺键/多键 `tsc` 报错）；占位符、ICU 标签与分支一致性由守卫测试保证。
6. **语言包即插件**：新增 `contributes.locales` 与 `locales/<locale>.json`；语言包插件可以只有 `manifest.json` + JSON，无需脚本；安装/停用/热更新语言包不用发版。插件自身也通过 `host.i18n` 本地化 manifest、命令、slot 与自绘 UI。
7. **前后端统一但不重复**：所有「最终显示在浏览器里」的文案由前端目录渲染；后端只传**错误码 / 结构化描述符 / 状态枚举**。只有文字要离开浏览器（QQ/Webhook 等外部渠道）或必须作为整篇文档冻结（自动任务交付报告）时，后端才按语言渲染——并且复用同一套语言包数据。
8. **只翻译界面，不翻译内容**：用户消息、文件名、路径、对话历史、工具输出、模型回复、插件写入的用户数据**永不自动翻译**，换语言也不改写历史文本。
9. **可迁移、可守卫**：存量中文分批抽取，中文守卫清单只减不增；新代码不允许再写死用户可见中文。

最终效果：中文系统用户开箱即用中文；英文/其它系统语言用户开箱即用英文；改 `settings.locale` 后顶栏/侧栏/设置/聊天/通知/日期数字与后端错误提示即时切换；社区可发布 `moor-lang-ja`、`moor-lang-fr` 这类纯 JSON 语言包插件，通过现有 URL/压缩包安装流程安装启用；停用语言包立即回退到系统解析出的内置语言（中文系统回 `zh-CN`，其它回 `en`）。

## 2. 不做什么（范围边界）

- **不在仓库内置/维护除中英以外的任何语言**：不维护 `zh-TW`、`ja`、`fr` 等内置目录；这些只通过语言包插件提供。
- **不按系统语言自动启用插件语言**：系统识别只在内置 `zh-CN` / `en` 之间解析；插件贡献的语言（如日语）必须用户在设置里显式选择后生效，避免装上语言包就擅自改界面语言。
- **不处理模型侧多语言**：系统提示词、工具描述、`aiLanguage` / 模型回复语言偏好不在本文范围；给用户看的工具名/说明属于 UI 标签，由前端目录管理，与模型实际收到的描述解耦。
- **不在运行时调用模型自动翻译**：非确定、慢、有费用和隐私风险；AI 只用于开发期草拟语言包（产出待审文件，不进运行时）。
- **不翻译用户内容与历史**：消息、文件、路径、终端输出、工具结果、模型回复、已生成的文档保持原样。
- **不引入完整 i18n 框架全家桶**：不引入 `i18next + react-i18next` / `react-intl` 的 Provider 与组件体系 / Lingui 宏 / typesafe-i18n 代码生成。只引入 **FormatJS 的 ICU 运行时核心**（`intl-messageformat` + `@formatjs/icu-messageformat-parser`），其余宿主机制自研（见 §4）。
- **后端不维护第二套界面翻译目录**：不在每个 service 里散落 `t()`，不翻译日志、诊断、审计、内部堆栈。
- **v1 不做完整 RTL 视觉适配**：核心会写 `<html dir>` 并鼓励新 CSS 用逻辑属性，但现有 54 个样式模块的物理属性迁移列为后续；v1 面向 LTR 语言。
- **v1 不做用户自定义词条覆盖 UI**：先由语言包插件覆盖；数据层预留最高优先级槽位。
- **不改 `packages/engine`**：零依赖、八端口保持不变；`packages/i18n` 属宿主共享库，不被 engine 依赖。

## 3. 方案

### 3.1 语言模型与作用域

| 概念 | 存放 | 说明 |
| --- | --- | --- |
| 界面语言 `locale` | `settings.locale`（服务端持久化） | 取值：`"system"`（默认）或 BCP-47 标签（`zh-CN` / `en` / 插件提供的 `ja` 等）；兼容旧用户：缺失时归一化为 `"system"` |
| 系统语言解析 | 前端 `resolveSystemLocale()` | 遍历 `navigator.languages`（空则 `navigator.language`）：任一以 `zh` 开头（大小写不敏感）→ `zh-CN`；否则 → `en`。**只解析到内置 `zh-CN` / `en`** |
| 内置语言 | `@app/i18n/locales/zh-CN.ts`、`en.ts` | 仓库只维护这两套；`zh-CN` 是键真源 |
| 插件语言 | `locales/<locale>.json`（语言包插件） | 其它所有语言都由用户/社区插件提供；仅在用户显式选中时生效 |
| 用户内容 | 不变 | 对话、文件、历史、外部输入输出永不翻译 |

`settings.locale = "system"` 的解析结果：

```
navigator.languages = ["zh-TW", "en-US"] → 含 zh 开头 → "zh-CN"
navigator.languages = ["en-US", "zh-CN"] → 含 zh 开头 → "zh-CN"（用户偏好里有中文即视为中文用户）
navigator.languages = ["ja-JP", "en-US"] → 无中文     → "en"（非中文直接用英文，不自动用日语插件）
navigator.languages = ["fr-FR"]          → 无中文     → "en"
```

- 语言切换只改渲染层与 `settings.locale`，不改任何持久化内容。
- 若显式选中的语言（如某插件语言包）被停用/删除，前端即时回退到 `resolveSystemLocale()` 的结果（中文系统 `zh-CN`，其它 `en`），不强制改设置值，插件重新启用后恢复。

### 3.2 消息格式与共享库 `packages/i18n`（新增）

新增零 React、零 DOM、零 IO 的工作区包 `@app/i18n`，被 `apps/server` 与 `apps/web` 同时依赖（`packages/engine` 不依赖）：

```
packages/i18n/src/
  index.ts          // createTranslator、formatMessage、mergeLocalePacks、resolveSystemLocale、fallback 链
  locales/
    zh-CN.ts        // 唯一键真源：export default { "chat.send": "发送", ... } as const
    en.ts           // satisfies Record<MessageKey, string>（tsc 强制键完整，与 zh-CN 同 PR 维护）
    pseudo.ts       // 仅开发/E2E：en-XA 拉长伪语言（非产品语言，不打包进生产语言列表）
  types.ts          // MessageKey（由 zh-CN 推导）、LocalePack、LocalizedText
  format.ts         // 基于 intl-messageformat 的格式化；富文本返回 AST/parts 供 React 映射
  merge.ts          // 插件语言包校验、优先级合并、原型污染/大小限制
```

- **仅两套内置目录**：`zh-CN.ts` 与 `en.ts`。`zh-CN` 是键集合与源文案真源；`en` 必须 100% 覆盖（CI `--strict`）；日常改文案的 PR 必须**同一提交同时更新中英两套目录**。`pseudo.ts` 只服务溢出测试，不进设置语言列表。
- **消息目录**：扁平点分键（`"chat.send"`、`"settings.plugins.title"`、`"error.fs.notFound"`），查找 O(1)；TS 模块与 JSON 语言包同构。
- **格式**：标准 ICU MessageFormat。例：
  ```ts
  // zh-CN.ts
  "chat.messageCount": "{count, plural, other {# 条消息}}",
  "chat.copyHint": "已复制，<link>查看详情</link>",
  // en.ts
  "chat.messageCount": "{count, plural, one {# message} other {# messages}}",
  "chat.copyHint": "Copied. <link>View details</link>",
  ```
  格式化由 `intl-messageformat` 完成（`Intl.PluralRules` / `NumberFormat` / `DateTimeFormat` / `ListFormat` 等）；前端 `<RichMessage>` 用 `@formatjs/icu-messageformat-parser` 的 AST 把白名单 `<tag>…</tag>` 映射为 React 节点，不拼 HTML、不 `dangerouslySetInnerHTML`。
- **类型安全**：`type MessageKey = keyof typeof zhCN`；`t(key: MessageKey, params?)`；`en.ts` 用 `satisfies Record<MessageKey, string>`。插件 JSON 语言包运行时校验，键集合缺失项回退到默认内置语言。
- **回退链**：`active locale 精确匹配 → 主语言子标签（zh-TW → zh）→ 系统解析出的内置语言（zh-CN 或 en）→ 另一内置语言（en 或 zh-CN）→ key 本身`。生产静默回退；`DEV` 下缺键显示 `⟦key⟧` 并 `console.warn` 一次。
- **共享合并逻辑**：语言包校验（拒绝 `__proto__`/`constructor` 键、单文件 ≤256KB、键/值长度上限）与多来源合并（内置 → 插件语言包按 `priority`/启用顺序 → 预留用户覆盖层）只在 `@app/i18n` 实现一份，后端加载校验与前端运行时共用，避免两边规则漂移。
- **格式化封装**：`createTranslator({ locale, messages, fallbackMessages })` 返回 `{ t, formatNumber, formatDate, relativeTime, formatList, collator }`；React 侧用 `useSyncExternalStore` 订阅 locale store，非 React 代码调用全局 `t()`，与 `sound.ts` / `theme.ts` 现有模式一致。

### 3.3 协议与设置（`packages/protocol`）

- `SettingsView` / `SettingsPatchInput` 新增 `locale: string`，默认 `"system"`。服务端校验格式：`"system"` 或 `/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/`，长度 ≤35；不校验是否已安装（插件语言可随时装/卸）。
- 新增可本地化协议类型：
  ```ts
  export interface LocalizedText {
    key: string;                               // 用户可见消息键（如 "auto.pause.budget"）
    params?: Record<string, string | number>;  // ICU 变量/复数参数
  }
  export interface LocalizedError extends LocalizedText {
    code: string;                              // 稳定错误码，如 "fs.not_found"
    message?: string;                          // 旧字段：兜底/日志，不保证语言
  }
  ```
- 插件协议 `packages/protocol/src/plugin.ts`：
  - 新增权限 `"i18n"`（第 22 项）：允许 `contributes.locales[].host=true` 向**宿主界面**贡献/覆盖文案；插件只翻译自身字符串不需要该权限。权限扩大沿用现有 409 `PERMISSION_ESCALATION` 确认。
  - 新增 `contributes.locales?: LocaleContribution[]`：
    ```ts
    interface LocaleContribution {
      locale: string;            // "ja" / "fr" / "zh-TW" …
      label: string;             // 母语自称 "日本語" / "Français" / "繁體中文"
      dir?: "ltr" | "rtl";
      priority?: number;         // 同 locale 冲突优先级，大者优先，默认 0
      host?: boolean;            // 是否贡献宿主界面文案
    }
    ```
  - 插件清单中 `description`、`contributes.tools[].description`、`contributes.commands[].description`、`contributes.slots[].title` 允许写 `"$t:<key>"` 引用自身语言包；普通字符串仍按字面量向后兼容。
  - 语言包插件可以只有 `manifest.json` + `locales/*.json`，不需要入口脚本。

### 3.4 前端运行时与交互（`apps/web`）

- 新增 `apps/web/src/i18n/`：
  - `index.ts`：locale store（`useSyncExternalStore`）、`useI18n()`、`t()`、`setLocale()`、`ensureLocale()`、`registerPluginLocalePack()`；
  - `RichMessage.tsx`：ICU 富文本标签 → React 组件映射；
  - `guard.test.ts` + `legacy-allowlist.ts`：目录/占位符守卫与中文硬编码棘轮（§3.7）。
- **默认语言与首屏**：`main.tsx` 在 `createRoot` 前同步解析 `settings.locale ?? "system"` → `resolveSystemLocale()` 得到 `zh-CN` 或 `en`，并 `await ensureLocale()` 加载所需目录（`zh-CN` 在主包；`en` 分块，带超时回退）；上次使用的显式 locale 缓存在 `localStorage`（`storageKey("locale")`）用于快捷恢复；随后拉取服务端 settings 校正。支持 `?lang=en|zh-CN|<plugin-locale>` 调试/E2E 覆盖（只影响当前页面）。
- **热切换**：`setLocale(next)` → 异步加载内置分块 / 已启用插件语言包 → `mergeLocalePacks`（复用 `@app/i18n`）→ 切换 store → 订阅组件重渲染一次；同步更新 `<html lang dir>`；**不卸载组件树**（输入框草稿、打开菜单、滚动位置保持）。
- **设置入口**：设置弹窗新增「外观与语言」区：
  - 语言选择器（复用 `Dropdown`，不用原生 `<select>`）：固定选项 `跟随系统`（副标题说明：中文系统用简体中文，其它用 English）、`简体中文`、`English`，其后是已启用插件提供的语言（无插件时只有前三项）；每项显示母语名称、来源徽标（`内置` / 插件名）与插件语言完整度百分比（相对 `zh-CN` 键数覆盖率；内置中英均 100%）。
  - 切换即预览，防抖 650ms 自动保存。
  - **语言来源提示（固定显示在选择器下方）**：文案明确说明「内置仅提供 简体中文 / English；其它语言可自行安装语言包插件，或在插件模式下让 AI 创建语言包插件」。不做预填提示词的「让 AI 生成」按钮——创建插件依赖系统提示词切换为插件模式（`builtin:plugin-dev`），仅靠一条用户消息并不可靠。
  - 说明文案：只影响界面语言，不翻译对话与文件内容。
- **文案抽取**：`zh-CN.ts` 逐字复制现有中文，不改文案/布局/交互；同轮补齐 `en.ts` 对应英文。分批：
  1. 壳层与设置：`App.tsx`、`Sidebar`、`TopBar`、`StatusBar`、`SettingsModal` + `components/settings/*`、`PluginsPanel`、通知/提示音/快捷键/主题/搜索；
  2. 聊天核心：`ChatView`、输入框/命令菜单/历史、`MessageItem`、`tool-meta.ts` 的 `TOOL_LABELS`、提问/审批卡、子代理、收件箱、待办；
  3. 功能面板：SCM/GitHub、自动模式、ACP、导入、文件/附件、终端、更新、分析；
  4. 零头：toast、`aria-label`、`data-tip`、确认框、空状态、占位符。
  - 模块顶层常量固化中文是重灾区：`TOOL_LABELS`、`SHORTCUT_ACTIONS`、`NOTIFY_MESSAGES`、`THINKING_OPTIONS`、`settingsSearch.ts` 索引、`composer-builtins.ts` 命令描述统一改为「存键/存函数，调用时 `t()`」。
  - `settingsSearch.ts` 搜索标题/正文在搜索时按当前 locale 渲染；排序用 `Intl.Collator`。
  - `format.ts` 里写死的「刚刚/秒前」等替换为 `@app/i18n` 的 `relativeTime` / 数字格式 helper。

### 3.5 后端用户可见文案策略（`apps/server`）

原则：**最终显示在浏览器 DOM / 浏览器通知里的文案由前端目录渲染；后端只做结构表达。** 用户可见的后端内容分四类处理：

| 类别 | 仓库中的典型位置 | 处理方式 |
| --- | --- | --- |
| **A. 错误、失败原因、校验提示**（数量最多） | `http/handle.ts` 与各模块抛出的 HTTP/业务错误；文件、定时、导入、归档、插件加载/安装/校验、更新、GitHub 等操作失败 | 返回 `LocalizedError`（`code + params`），前端 `describeError()` 用当前 locale 渲染 `error.<code>`；旧 `message` 保留兜底/日志。切换语言后已显示的错误提示也能即时变化 |
| **B. 状态、枚举、标签、说明** | `acp-chat/capabilities.ts` 的 `note`、审批内置规则理由、自动任务暂停/审计/应用状态、Git/GitHub 状态、设置 → 工具页展示的内置工具说明 | 后端只传枚举/代码/参数；前端目录提供文案。用户自写理由、模型生成的审计意见属内容，不翻译。设置→工具页的 UI 工具名/说明用前端 `tool.<name>.*` 目录，与模型侧工具描述解耦 |
| **C. 后端生成并持久化、之后展示的通知与摘要** | 定时任务运行标题/结果（如 `[定时] …` 前缀）、`schedule_runs` 错误、收件箱/对话来信通知、子代理完成提示、自动任务暂停摘要/报告/应用与回滚说明、导入结果摘要、默认对话标题 | 首选存**结构化描述符** `LocalizedText { key, params }` 或事实字段（状态/计数/原因码），由前端组装；已写入转录/历史的自然语言**冻结不改写**。自动任务交付报告这种整篇文档：优先拆结构化区块前端渲染；若保留 Markdown 成品，则在创建时按当时解析后的 `settings.locale`（中或英）渲染并随运行快照保存（历史稳定） |
| **D. 文字要离开浏览器的内容** | `plugins/qq` 发往 QQ 的消息、Webhook、未来的邮件/外部通知 | 这是唯一真正需要“后端/插件按语言渲染”的场景：按目标语言用 `@app/i18n` 的 `createTranslator` + 同一套语言包目录（中英 + 已启用语言包插件）渲染，发送时冻结；目标语言默认按系统解析后的内置语言或插件配置 |

**后端需要的实际改动**：

1. 协议错误码表与 `LocalizedError`/`LocalizedText`；新接口禁止只给成品句子。
2. 设置持久化 `locale`（默认 `"system"`）；提供 `Accept-Language`/设置解析 helper，给插件与 D 类路径用（解析规则与前端一致：中文 → `zh-CN`，非中文 → `en`，除非显式选了插件语言）。
3. 语言包基础设施：`PluginManager` 用 `@app/i18n` 校验并缓存插件 `locales/*.json`；`GET /api/plugins/:id/locales/:locale` 按需返回合并后的消息表；`/api/plugins?locale=` 解析 manifest 的 `$t:` 展示字段；冲突诊断提供给插件管理页。
4. 极少数后端渲染路径（D 类 + 保留的整篇报告）用 `createTranslator` 选择目录，不另建翻译表；内置语言只有 `zh-CN` 与 `en`，插件语言由已启用语言包提供。
5. **不改**：不建完整后端界面语言目录，不在每个 service 里 `t()`，不翻译日志/审计/诊断/内部错误堆栈；历史数据（旧 `message`、已存中文通知、旧报告）原样显示，不重写数据库。

### 3.6 插件本地化与语言包

**除中英外的全部语言都走语言包插件**。示例（日语）：

```
<pluginsDir>/moor-lang-ja/
  manifest.json          # permissions: ["i18n"], contributes.locales: [{ locale:"ja", label:"日本語", host:true }]
  locales/ja.json        # 扁平 ICU 键；"host.*" 前缀 = 宿主界面文案；其余 = 插件自身文案
```

```json
{
  "id": "moor-lang-ja",
  "name": "Japanese Language Pack",
  "version": "1.0.0",
  "permissions": ["i18n"],
  "contributes": { "locales": [{ "locale": "ja", "label": "日本語", "host": true, "priority": 0 }] }
}
```

- **语言包插件**：可纯 JSON；`locales/<locale>.json` 缺的键按回退链回退（插件语言 → 系统解析出的内置语言 → 另一内置语言）。插件管理页展示每个插件提供的 locale、完整度与 `host` 标记。
- **AI 生成语言包（仅在插件模式下）**：`builtin:plugin-dev` 提示词模板（`apps/server/src/modules/prompts/plugin-dev-prompt.ts`）与 `docs/plugin-development.md` §14 同步写入语言包插件的完整规范（目录结构、`i18n` 权限、`contributes.locales`、`host.*` 命名空间、ICU 键与示例、如何读取内置 `zh-CN`/`en` 键清单），并附一个可直接套用的模板；用户切换到「插件开发（Plugin Dev）」提示词配置后，让 AI 创建语言包插件即可产出合规目录/zip 插件，再用现有安装流程安装并确认 `i18n` 权限。AI 生成的插件默认不自动安装、不默认启用。设置页不提供预填提示词入口，仅在语言提示里告知这一方式。
- **权限与信任**：贡献宿主文案需 `i18n` 权限并在启用/覆盖升级时确认；复用现有签名校验、安装安全、文档同步纪律；`host.*` 只能覆盖/补充宿主消息键，纯文本渲染，无 HTML/脚本执行。
- **合并优先级**：预留给用户的覆盖层（v1 无 UI）→ 语言包插件（`priority` 大者优先，同 priority 按启用先后，再按 `pluginId` 字典序保证确定性）→ 内置同名语言目录（`zh-CN`/`en`）→ 回退链。同 locale 多插件冲突在插件管理页列出，不阻断。
- **后端校验**：用 `@app/i18n/merge` 的同一套校验与合并；语言包按需下发，不常驻内存；停用/卸载后立即从可用语言列表移除，若正选中则回退 `resolveSystemLocale()`。
- **插件 SDK 扩展**：
  - 前端 `ClientHost.i18n`（翻译自身不需要 `i18n` 权限）：
    ```ts
    readonly i18n: {
      readonly locale: string;
      readonly dir: "ltr" | "rtl";
      t(key: string, params?: Record<string, string | number>): string; // 插件命名空间内
      rich(key: string, params?: Record<string, unknown>): string | unknown; // 可选：ICU 富文本 parts
      onChange(cb: (locale: string) => void): DisposeFn;                // 切换语言免重载刷新自绘 UI
    };
    ```
  - 服务端 `host.i18n`（`i18n` 或按需可见）：`t(key, params?, locale?)`、`localeFor(req)`、`resolve()`；供 D 类外部渠道消息与插件需要返回用户可见文案时使用。
  - `packages/plugin-sdk/src/mock.ts` 补齐 `i18n`。
- **语言列表联动**：设置页语言选择器实时出现/消失；停用语言包后若当前语言失效，前端即时回退系统解析的内置语言并 toast 提示，不强制改设置值，重新启用后恢复。

### 3.7 守卫、工具与文档

- `apps/web/src/i18n/guard.test.ts`：
  1. 内置语言（`zh-CN`、`en`）键集合完全一致、无空值、ICU 占位符/标签/分支一致、`plural` 含 `other`；`en` 必须 100% 覆盖；
  2. 扫描 `apps/web/src/**/*.{ts,tsx}`（排除 `i18n/locales/**`、测试、fixture），字符串/JSX 文本含中文即失败；未迁移文件登记 `legacy-allowlist.ts`（**棘轮：只减不增**）；
  3. 动态拼接键走白名单/类型收窄。
- 工具：
  - `scripts/i18n-report.mjs`：输出两套内置目录的一致性/缺失键（CI `--strict`）；对插件语言包作者输出缺失键与完整度（不要求 100%）；
  - `en-XA` 伪语言仅 dev/E2E 可见，拉长文案抓截断溢出；
  - 可选 `scripts/i18n-draft.mjs`：读缺失键，经现有模型接口生成待审翻译草稿到临时目录，人工审核后提交；不进 CI、不写源码。
- 文档与 AI 提示词：`docs/plugin-development.md` 增加「本地化与语言包插件」章节（manifest/权限/`host.i18n`/示例/完整键清单获取方式/如何发布非中英语言包/AI 生成模板），并同步更新 `modules/prompts/plugin-dev-prompt.ts`（内置「插件开发」提示词模板）使其能生成合规语言包插件；实现后回写 `docs/design-philosophy.md`、`docs/project-outline.md`、`docs/common-components.md`（新组件）与根 `README.md`。
- 参考示例：`plugins/moor-lang-ja/`（或 `plugins/lang-fr/`）最小纯 JSON 语言包，作为社区语言包模板；不再内置其它语言。

### 3.8 对 `docs/design-philosophy.md` 原则的影响

- 前端/宿主新增一个共享零框架依赖包 `@app/i18n`（只依赖 FormatJS ICU 运行时核心），不触碰 engine 八端口与零依赖。
- 仓库语言资产收敛为「中英内置 + 其余皆插件」，降低发版维护面；系统语言解析规则固定为中文→`zh-CN`、非中文→`en`。
- 插件权限新增 1 项（`i18n`）与贡献点 `contributes.locales`；沿用声明式权限与 409 升级确认，不改变非沙箱边界声明。
- 后端确立「UI 文案前端渲染、协议传代码/描述符、后端仅对离开浏览器或冻结文档渲染」的分层原则。

### 3.9 关键文件清单

| 层 | 位置 |
| --- | --- |
| 共享库（新增） | `packages/i18n/src/{index,types,format,merge}.ts`、`locales/{zh-CN,en,pseudo}.ts`、单测 |
| 协议 | `packages/protocol/src/index.ts`（`locale`、`LocalizedText`/`LocalizedError`）、`packages/protocol/src/plugin.ts`（`i18n` 权限、`contributes.locales`、`$t:`） |
| 服务端 | `modules/settings/{service,routes}.ts`（locale 校验持久化）、`modules/plugins/{manager,routes,manifest,plugin-docs}.ts` + `platform/`（语言包加载/接口/冲突诊断）、各模块错误改 `code+params`（分批）、`modules/auto` / `schedules` / `inbox` / `links` 等持久化展示文本结构化 |
| 前端 | `apps/web/src/i18n/{index,RichMessage,guard.test,legacy-allowlist}.tsx/ts`、`main.tsx`、`App.tsx`、`components/`、`features/`（分批抽取）、`settingsSearch.ts`、`tool-meta.ts`、`notify.ts`、`shortcuts.ts`、`composer-builtins.ts`、设置语言面板 |
| 插件 SDK | `packages/plugin-sdk/src/{index,mock}.ts`（`ClientHost.i18n` / 服务端 `host.i18n`） |
| 参考插件 | `plugins/moor-lang-ja/`（最小纯 JSON 社区语言包模板） |
| 文档 | 本文件、`docs/plugin-development.md` §14、`docs/project-outline.md`、`docs/common-components.md`、`docs/design-philosophy.md`、`README.md` |

## 4. 依赖取舍（为什么是 FormatJS 核心，而不是 i18next / 全家桶 / 纯自研）

| 方案 | 好处 | 不选的原因 |
| --- | --- | --- |
| **`intl-messageformat` + `@formatjs/icu-messageformat-parser`（选用）** | 完整 ICU 语义（多语种复数/序数/select/富文本标签/数字日期格式）经社区长期验证；标准 ICU JSON 可直接进 Crowdin/Lokalise/POEditor/Weblate 与 i18n-ally；不绑定 React Provider，沿用现有 store；前后端可共用；社区语言包格式标准、作者门槛低 | 需新增两个小型运行时依赖（仅 web/server/`@app/i18n`，engine 不受影响）；包体略增（可接受） |
| 纯自研 `formatMessage` | 零依赖、体量最小 | ICU 子集有限、多语种复数/富文本容易踩坑、翻译平台不认自定义语法；社区语言包作者难以上手；长期维护与测试成本高 |
| `i18next + react-i18next` | 生态最大、懒加载/命名空间成熟、上手快 | 仍不自带完整 ICU（需额外 i18next-icu + intl-messageformat）；类型安全需额外工具链；Provider/实例化与插件命名空间、宿主热切换仍需自研胶水 |
| `react-intl`（FormatJS 全家桶） | `<FormattedMessage>`/`<Trans>` 组件现成、ICU 完整 | 依赖 `IntlProvider` 树与较重的 React 绑定；本项目已有外部 store 热切换模式与非 React 全局 `t()`，只取核心解析/格式化 + 自研薄绑定更轻 |
| Lingui / typesafe-i18n | 编译期宏/生成强类型、包体小 | 引入 Vite/Babel 宏或代码生成 watch，侵入构建流程；动态键与插件运行时目录仍需额外机制 |

**结论**：用 FormatJS ICU 核心做解析/格式化；消息键类型、locale store、富文本 React 映射、语言包插件合并全部自研并收在 `@app/i18n` 一层，后续如要换实现只改 `format.ts`。

## 5. 风险与边界情况

- **系统语言识别改变现有用户默认界面**：此前所有用户都看中文；此方案下非中文系统用户默认变英文（符合本次要求）。用户可手动切回简体中文。繁体中文系统按规则归入 `zh-CN`（简体）；想要繁体需安装 `zh-TW` 语言包插件并显式选择。
- **只维护两套目录的压力**：任何新增 UI 文案必须同 PR 同时写 `zh-CN` 与 `en`，否则 CI 失败；这是刻意的质量门禁。
- **模块顶层常量固化文案**：`TOOL_LABELS`、`SHORTCUT_ACTIONS`、`NOTIFY_MESSAGES`、`THINKING_OPTIONS`、`settingsSearch` 索引、`composer-builtins` 是重灾区；统一改存键/函数，守卫测试兜底。
- **切换语言残留旧文案**：`useMemo`/模块缓存提前固化的 label 需加 `locale` 依赖或在渲染时由 `t()` 派生；`onChange` 通知插件刷新自绘 DOM。
- **首屏闪烁**：`main.tsx` 阻塞等待解析出的内置语言分块（超时回退）；`zh-CN` 在主包；`en` 分块预加载。
- **文案变长溢出**：英文普遍比中文长，设置行、顶栏、菜单、移动端易截断；`en-XA` 伪语言 + 真机 E2E 检查。
- **富文本标签**：只映射白名单标签（如 `link`/`b`/`code`）到 React 元素，解析未知标签回退纯文本；禁止 HTML 注入。
- **语言包冲突与恶意内容**：`priority` + 启用顺序 + `pluginId` 确定性排序；`host.*` 覆盖需 `i18n` 权限并提示；只存纯文本、拒绝原型污染、限制大小；损坏 JSON 不阻塞启动并回退内置。
- **插件语言停用/删除**：当前 locale 失效即时回退 `resolveSystemLocale()`（中文系统 `zh-CN`，其它 `en`）+ toast，不强制改设置值；重新启用后恢复。
- **旧数据兼容**：`settings` 无 `locale` 归一化为 `"system"`；旧接口仅 `message` 时显示原文；旧插件 manifest 字符串字段照常工作；旧中文通知/报告/转录不改写。
- **服务端错误码迁移**：`describeError()` 兼容无 code；新 code 必须进统一码表并补测试；未知 code 回退 `message`。
- **后端报告类文本**：整篇 Markdown 报告如果渲染时选语言会导致历史报告随界面语言变化，需明确采用「创建时按当时 locale 快照」或「结构化区块前端渲染」二选一并在各模块落地时记录；快照语言只能是当时解析出的中或英（除非用户显式选了插件语言且后端已有该语言包）。
- **多标签页**：保存 locale 后可经 `BroadcastChannel("moor-locale")` 同源同步（增强项）。
- **测试数据卫生**：翻译草稿、伪语言截图等临时产物按 `docs/dev-conventions.md` 放临时目录 / `.tmp/` 并清理。

## 6. 验证计划

- `npm run typecheck`：`zh-CN`/`en` 键完整性、协议新字段、SDK 类型。
- `npm run test`：`@app/i18n` 格式化/合并/回退/`resolveSystemLocale` 单测（zh / zh-TW / en / ja / 空语言列表）；目录守卫与中文棘轮；插件语言包加载/冲突/非法输入测试；SDK mock；现有 `*.test.tsx`（默认走系统解析，测试环境固定中文以保持断言稳定）回归。
- `npm run test:it`：settings locale 持久化与校验（默认 `"system"`）；插件 locales 接口；错误响应 `code+params` 契约；外部渠道按 locale 渲染（复用同一目录）。
- `npm run build` + `scripts/i18n-report.mjs --strict`：构建通过、`zh-CN` 与 `en` 均 100%，语言分块懒加载。
- 真机 E2E（`scripts/e2e-kit`）：
  - 浏览器语言 `zh-TW` + 未设置 locale → 界面为简体中文；`en-US` / `ja-JP` / `fr-FR` → 界面为英文；`zh-CN` → 中文；
  - 设置显式切到 `English`/`简体中文` 立即生效且保留输入草稿，刷新保持；
  - 安装并启用纯 JSON 语言包（如 `ja`）→ 语言列表出现 `日本語`，显式选择后生效，停用立即回退系统解析的内置语言并 toast；
  - `en-XA` 关键按钮不裁切。临时插件与隔离数据目录在测试后清理。

## 7. 实施阶段与记录（实现后补充）

- **阶段 1（共享内核 + 前端）**：`@app/i18n` 包（ICU 格式化、`zh-CN`/`en`/pseudo 目录、系统语言解析、合并校验）+ protocol `locale`/`LocalizedText` + 前端 i18n store/RichMessage/设置语言选择器（跟随系统/简体中文/English/插件语言）+ 壳层/设置/通知抽取（中英同步）+ 守卫与棘轮。
- **阶段 2（后端可见文案治理）**：错误码表与 `describeError`；`acp-chat/capabilities`、审批内置理由、自动模式状态/摘要、定时/收件箱/来信通知、默认标题、导入结果等改为代码/描述符/结构化字段；历史数据不改写。
- **阶段 3（插件语言包与 SDK）**：`i18n` 权限、`contributes.locales`、`locales/*.json` 加载/接口/冲突诊断、`ClientHost.i18n` / 服务端 `host.i18n`、mock、`plugins/moor-lang-ja/` 模板、插件手册 §14、`plugin-dev` 提示词模板加入语言包规范/模板、插件管理页本地化信息块、语言选择器下方的「仅内置中英，其它语言可自行安装或在插件模式下让 AI 创建语言包插件」提示。
- **阶段 4（全量界面抽取 + 外部渠道/报告）**：聊天核心 → 功能面板 → 零头；`legacy-allowlist` 清零；`settingsSearch`/`tool-meta`/`notify`/`shortcuts` 键化；QQ 插件等外部渠道按目标语言渲染；整篇报告语言策略落地；文档回写与伪语言 E2E。

## 8. 实施记录（2026-12-31 完成）

### 已完成内容

- **共享包 `@app/i18n`**（`packages/i18n/`，仅依赖 `intl-messageformat` + `@formatjs/icu-messageformat-parser`，engine 不依赖）：
  - `createTranslator` / `formatMessage` / `formatMessageRich`（支持复数、select、序数、# 占位、白名单富文本标签映射）、`inspectIcuMessage` 严格校验变量/标签/plural `other`；
  - `merge.ts` 共享校验与确定性合并（拒绝 `__proto__`/`constructor`/嵌套对象/坏 ICU，单文件 ≤256KB，无 `i18n` 权限仅允许 `plugin.<id>.*` 或 `<id>.*` 自身命名空间键）、`buildFallbackChain`、`resolveSystemLocaleFrom`（含 zh → `zh-CN`，否则 `en`）；
  - `pseudo.ts` 提供 `en-XA` 拉长伪语言生成器（不进设置列表）。
- **内置目录与全量前端抽取**：
  - 11 个领域切片聚合于 `src/locales/zh-CN.ts` 与 `en.ts`，**共 3,503 个键、中英 100% 对齐**（`en` 用 `satisfies Record<MessageKey, string>` 编译期强约束）；
  - 覆盖壳层、全部设置面板与搜索索引、聊天核心（ChatView/MessageItem/QuestionCard/工具标签/斜杠命令）、ACP、自动任务、分析、SCM/GitHub、模型供应商、定时任务、导入、更新、附件、文件、终端与插件宿主 toast；
  - 模块顶层常量（`TOOL_LABELS`、`SHORTCUT_ACTIONS`、`NOTIFY_MESSAGES`、`PERMISSION_LABEL` 等）统一改为函数内 `t()` 或 Proxy getter 动态求值；`useMemo`/`useCallback` 补 `locale` 依赖。
- **前端运行时与交互**：
  - `apps/web/src/i18n/index.ts` 基于 `useSyncExternalStore` 的热切换 store（镜像 `settings.locale` 到 localStorage + `BroadcastChannel("moor-locale")` 多标签同步，写 `<html lang dir>`）；
  - `RichMessage.tsx` 富文本白名单组件（无 HTML 注入）、`LanguagePanel.tsx`（设置 → 语言与地区，含系统/中英/插件语言、覆盖率、回退提示）；
  - 语言包失效回退：立即回退 `resolveSystemLocale()` 并弹 toast，**不改服务端 `settings.locale`**，重新启用后自动恢复；
  - `api.ts` 错误响应按 `error.<code>` 目录优先渲染（可带 `params`），未知 code 回退后端 `message`；`describe-error.ts` 提供 `describeErrorText` 供后续结构化描述符迁移使用。
- **协议、服务端与 SDK**：
  - `SettingsView`/`SettingsPatchInput` 新增 `locale`（默认 `"system"`，严格 BCP-47/`system` 校验持久化）；`LocalizedText`/`LocalizedError`/`LocaleContribution` 类型；
  - `i18n` 权限（第 22 项）与 `contributes.locales`（含 409 `PERMISSION_ESCALATION` 权限扩大确认兼容）；
  - `PluginLocaleService`（`modules/plugins/locales.ts`）提供 `GET /api/plugins/locales`、`/locales/builtin-keys`、`/locales/:locale/host`、`/:id/locales/:locale`、`/api/plugins?locale=` 的 `$t:` manifest 展示字段解析；插件详情页展示语言包完整度与冲突数；
  - 插件 SDK：客户端 `host.i18n`（`t`/`dir`/`locale`/`onChange`，无需权限）与服务端 `host.i18n`（`t`/`tAsync`/`resolve`/`localeFor`）及 mock 均已落地；
  - 纯 JSON 参考插件 `plugins/moor-lang-ja/`（目录名与 manifest.id 一致，仅 `manifest.json` + `locales/ja.json`）。
- **后端可见文案治理与外部渠道**：
  - `HttpError`/`handle.ts` 支持 `params` 透传；内置审批规则带 `reasonCode`（审批卡目录含 `approval.reason.<code>` 中英词条）；ACP capabilities 带 `noteCode`（前端优先按 `acp.note.<code>` 渲染）；
  - D 类外部渠道示例：QQ 插件分块省略后缀、Webhook 测试消息按发送时解析 locale（中英目录）渲染并冻结。
- **守卫、脚本与文档**：
  - `apps/web/src/i18n/guard.test.ts`：全量 3,503 键一致性/ICU 语法/变量标签匹配守卫 + 基于 esbuild（剥离注释/JSX/正则）的全仓中文硬编码扫描，**`legacy-allowlist.ts` 已清零（0 文件）**，仅精确豁免非 UI 协议标记、命令中文输入别名与发给 AI 的提示词常量；
  - `scripts/i18n-report.mjs`（`npm run i18n:report` / `--pack <dir>`）与可选草稿脚本 `scripts/i18n-draft.mjs`（输出到临时目录，不改源码）；
  - 文档与提示词：`docs/plugin-development.md` §14、`plugin-dev-prompt.ts` 语言包模板、`docs/design-philosophy.md`、`docs/project-outline.md`、`docs/common-components.md`、根 `README.md` 均已同步。

### 验证结果

- `npm run typecheck`：通过（0 错误）。
- `npm run i18n:report`：zh-CN=3503 / en=3503，100% 通过。
- `npm run build`：通过。
- 单测 + 组件测试（1004 项）：983 通过；20 项失败经 `git stash` 干净基线核对为**本机环境固有的同一批失败**（exec PATH 与 auto/git 测试，与未改代码时完全相同），**零新增失败**，新增 i18n 单测全过。
- 集成测试（`tests/integration/i18n.itest.ts`）：设置持久化/校验、纯 JSON 语言包安装启停、权限隔离与 `$t:` 解析通过（其余集成测试中仅 `links.itest.ts` 一项因上述基线 `ls` 环境问题失败，干净基线亦失败）。
- 真机 E2E（`npm run test:e2e:i18n` / `npx tsx scripts/i18n-e2e.ts`）**10/10 通过**：`ja-JP` 系统解析为英文、`zh-TW` 系统解析为简体中文、UI 点击切换 English 立即热生效、刷新持久化、纯 JSON 日语语言包启用后语言列表出现「日本語」、UI 显式选择后 `<html lang="ja">` 生效、停用后自动回退内置语言且不覆盖 `settings.locale` 设置值；所有临时构建/数据/插件产物均在系统临时目录，测试结束自动删除。

### 已知边界与后续可迭代项

- 默认系统解析规则按设计固定为「中文 → `zh-CN`，非中文 → `en`」；装了日语包也不会自动选日语，需用户显式选择（设计决策）。
- 后端仍有部分模块返回英文业务错误句（带 `code`）直接透传显示，尚未逐条录入 `error.<code>` 目录；`LocalizedError` 与 `describeErrorText` 基础设施已就绪，可后续增量补目录即可热翻译，无需改协议。
- 内置目录未按 locale 做代码分割懒加载（中英同包以换取首屏零闪烁与同步 `t()`）；若要压缩主包体积，可在后续把 `en` 目录改为动态 import 分块，并缓存内置覆盖合并结果。
- v1 未做完整 RTL CSS 逻辑属性迁移（`<html dir>` 已正确写入）；`en-XA` 伪语言已可用，真机截断回归可后续跑 `en-XA` 视觉检查。


### 防疏于维护加固（2026-12-31 追加）

- 新增权威日常维护手册 `docs/i18n.md`，并从 `AGENTS.md`（根级必读）、`CLAUDE.md`、`.github/copilot-instructions.md`、`docs/README.md` 索引同步引用；`docs/README.md` 原规则要求所有模型先读 AGENTS.md 与 docs/README.md，确保 i18n 强约束在任务入口可见。
- `useI18n().t` 与前端全局 `t` 的键参数收紧为 `MessageKey`（字面量拼错在 `tsc` 直接报错；普通 `string` 需显式 `as MessageKey` 收窄或使用 `tDynamic`），并新增 `type-guard.test-d.ts` 以 `@ts-expect-error` 负向断言防止未来把签名放宽回 `string`。
- `guard.test.ts` 新增「动态模板键前缀必须命中目录真实键」与「插件 i18n 契约和手册/plugin-dev 提示词同步」测试。
- 新增 `.github/workflows/i18n-guard.yml` 在 push/PR 强制运行报告脚本、typecheck 与 i18n 相关测试。
