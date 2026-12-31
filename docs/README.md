# app 文档索引

- **项目地图同步硬规则（强制）**：`docs/project-outline.md` 是仓库地图。凡新增/删除/重命名模块、修改工具名/数量、MCP 脚本或改变模块职责，**必须同一轮同步更新 `project-outline.md`**；如果你发现文档/地图与代码不一致，**先以源码核实后当场改对**，不要沿用旧地图找路。
| 文档 | 内容 |
| --- | --- |
| [common-components.md](./common-components.md) | **通用组件与公共工具清单**：已有可复用组件/工具函数、参数说明与使用规则（新增 UI 前先查这里，避免重复造轮子）；含样式约定与弹层 `z-index` / Portal 层级规范（§6.1） |
| [design-philosophy.md](./design-philosophy.md) | **项目设计思路**：引擎/服务端/前端的分层与不变量、数据与持久化约定、新增功能检查清单（防止偏离初始设计） |
| [project-outline.md](./project-outline.md) | **项目大纲**：按功能快速定位代码位置（引擎、协议、服务端模块、Web 组件、数据文件、文档） |
| [dev-conventions.md](./dev-conventions.md) | **开发公约（临时产物卫生）**：临时测试数据、一次性脚本、隔离验证数据目录与截图该放哪（系统临时目录或 `.tmp/`）、怎么清理、哪些地方不能放 |
| [ai-testing.md](./ai-testing.md) | **测试与 AI 自测指南**：假模型网关 + `startApp` 进程内集成测试、前端组件测试、测试分层命令与环境约束 |
| [i18n.md](./i18n.md) | **多语言开发与维护手册（触碰 UI 文案/错误码/语言包插件时必读）**：中英同步切片规则、ICU 模板写法、MessageKey 类型安全、模块顶层禁固化 t()、动态键收窄、插件语言包规范与 CI 门禁 | 
| [plugin-development.md](./plugin-development.md) | **插件开发手册（Omni Plugin System）**：manifest/权限/API 全签名/全流程点位/插件叠插件/内置功能热插拔/在线压缩包与 GitHub URL 安装打包/安装版路径差异/在线热改与测试 |
| [../design/README.md](../design/README.md) | **新功能设计文档目录**：新功能动手前先把设计方案写进 `design/`，模板见该目录 README |

> 约定：新增或修改可复用组件/工具函数时必须同步更新 `docs/common-components.md`；新增模块、重要文件或功能入口时同步更新 `docs/project-outline.md`；涉及架构取舍或新交互范式时，先在 `design/` 写设计文档并在 `docs/design-philosophy.md` 记录结论；临时测试数据/脚本/截图按 `docs/dev-conventions.md` 放置并在收尾时清理。

根目录 [README.md](../README.md) 面向使用者，说明安装、功能与接口；本目录面向开发者，记录「东西在哪、为什么这么设计、有哪些现成零件」。
