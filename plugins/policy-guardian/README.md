# Policy Guardian（policy-guardian）

基于 Omni Platform 2.0 `host.policy` 的策略、审批与审计中心参考插件。

## 能力
- 默认策略：拒绝 `bash` 中的 `rm -rf*`（`deny`），`git push*` 触发人工审批（`ask`）。
- 所需权限：`policy`、`pipeline`（供 `autoEnforce` 挂接管线）、`storage`（持久化规则）、`http`、`events`、`ui:slots`、`ui:notify`。
- 通过 `host.policy.autoEnforce()` 自动挂接 `tool:before_exec` 拦截与 `tool:after_exec` 审计。
- 审批请求同时推送到「设置 → 插件」顶部的待审批面板与宿主 `/api/plugins/approvals/*` 接口。
- 审计日志自动脱敏 API Key / Bearer Token / `password` 字段，保存在 SQLite `omni_audit` 表。
- UI：设置 → Policy Guardian 面板查看规则与日志；顶栏「更多」菜单快速打开弹窗；支持在线测试文本脱敏。

## 安装
在「设置 → 插件」选择本地目录 `<repo>/plugins/policy-guardian` 安装并启用，要求 Moor >= 0.4.0 且支持 `policy` 权限。

## HTTP Hooks（前缀 `/api/plugins/policy-guardian/hooks`）
- `GET /state`：返回当前规则与最近 80 条审计日志。
- `PUT /rules`：全量替换规则（body `{ rules: PolicyRule[] }`），持久化到 KV `rules`。
- `POST /test-redact`：对 body `{ text }` 执行脱敏并返回 `{ redacted }`。
