# moor-lang-ja（日语语言包参考模板）

纯 JSON 语言包插件示例：**只有 `manifest.json` + `locales/ja.json`**，无 `server.mjs` / `client.mjs`。

## 结构

- `manifest.json`：声明 `permissions: ["i18n"]` 与 `contributes.locales`（`locale: "ja"`, `label: "日本語"`, `host: true`）。
- `locales/ja.json`：扁平 ICU MessageFormat 键值。键名与 `@app/i18n` 内置 `zh-CN` 目录一致即可覆盖/补充宿主界面文案；以 `plugin.moor-lang-ja.*` 为前缀的键属于插件自身命名空间。

## 行为

- 安装启用后，设置 → 语言与地区 中出现「日本語」，需**用户显式选择**后生效（系统语言为日语时仍默认回退 English）。
- 日语目录未翻译的键按回退链自动回退到系统内置语言（中文系统 `zh-CN`，其它 `en`）。
- 停用/卸载插件后，若正在使用日语，界面立即回退系统内置语言并提示；重新启用后自动恢复。

## 制作其它语言包

复制本目录为 `<your-lang-pack-id>`（id 需与目录名一致，满足 `^[a-z0-9][a-z0-9-]{1,48}$`），修改 `contributes.locales[].locale` 与 `label`，按 `packages/i18n/src/locales/en.ts` 键清单补全翻译即可。可通过 `node scripts/i18n-report.mjs --pack plugins/moor-lang-ja` 查看覆盖率。
