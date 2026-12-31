# Copilot Instructions

- Always read `AGENTS.md` and `docs/README.md` before proposing or editing code, and follow their mandatory rules.
- i18n: `zh-CN` is the source of truth (`packages/i18n/src/locales/zh-CN/*.ts`) and `en` (`en/*.ts`) must stay 100% in sync with identical ICU placeholders/tags. Never hardcode user-visible Chinese UI strings in `apps/web/src` (zero allowlist), never call `t()` at module top-level, never translate model prompts/user history. Full guide: `docs/i18n.md`.
