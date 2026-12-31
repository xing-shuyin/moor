# CLAUDE.md

本仓库对 AI 编码代理的统一约束见 [AGENTS.md](./AGENTS.md)，动手前必须完整阅读并执行，随后先读 `docs/README.md`。

其中多语言（i18n）特别强规则：
- 内置只维护 `zh-CN` 与 `en`，新改 UI 文案必须同轮同步两套目录切片；禁止英文值写中文、禁止模块顶层固化 `t()`、禁止把 `legacy-allowlist.ts` 加回非空清单。
- 详细规则与代码模板必读 [`docs/i18n.md`](./docs/i18n.md)。
