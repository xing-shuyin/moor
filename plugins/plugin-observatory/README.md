# Plugin Observatory（plugin-observatory）

基于 Omni Platform 2.0 `host.telemetry` 与 `/api/plugins/runtime/introspect` 的全插件观测与健康中心。

## 能力
- 展示宿主自动采集的每个插件钩子/HTTP/服务调用次数、平均与最大耗时、错误次数、最近错误与重载次数。
- 列出能力契约（`capabilities`）与全部持久后台任务（`jobs`）状态。
- 一键导出脱敏诊断包 JSON（`/api/plugins/runtime/diagnostics`），可直接发给插件开发者排查问题。

## 安装
在「设置 → 插件」安装 `<repo>/plugins/plugin-observatory` 目录并启用，然后在「设置 → Plugin Observatory」查看。

## HTTP Hooks
- `GET /api/plugins/plugin-observatory/hooks/overview`：返回本插件的 `host.telemetry` 快照与 `host.jobs.list()`。
