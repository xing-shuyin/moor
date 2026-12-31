/**
 * 中文硬编码棘轮清单（只减不增）：
 * - 记录仍含用户可见中文字符串的非测试源码相对路径（相对于 `apps/web/src`）。
 * - 全量抽取完成后已清零，守卫测试 `MAX_LEGACY_ALLOWLIST_FILES = 0` 保证它永远不能增长；
 *   新写死的用户可见中文（不在非 UI 白名单模式内）会直接令测试失败。
 */
export const LEGACY_CHINESE_ALLOWLIST: readonly string[] = [];
