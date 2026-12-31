/**
 * 编译期负向测试（由 `npm run typecheck` 检查，vitest 不执行）：
 * 如果未来有人把 `t` 的参数放宽回普通 `string`，下面的 `@ts-expect-error` 会变成「未使用的指令」导致 typecheck 失败。
 * 因此这能保证「拼错字面量键名必须在编译期报错」这条契约永不退化。
 */
import type { MessageKey } from "@app/i18n";
import { t } from "./index";

export function __typeContractAssertions__(count: number) {
	// 合法字面量键必须可编译
	t("common.save");
	const k: MessageKey = "common.cancel";
	t(k);
	t("time.secondsAgo", { count });

	// @ts-expect-error 不存在的键必须在编译期被拒绝
	t("chat.__definitely_not_a_real_key__");

	const dynamicKey: string = "common." + "save";
	// @ts-expect-error 普通 string 变量不能不经收窄直接传给 t
	t(dynamicKey);
}
