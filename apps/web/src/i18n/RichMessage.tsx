import { Fragment, type ReactElement, type ReactNode } from "react";
import { formatMessageRich } from "@app/i18n";
import type { MessageKey } from "@app/i18n";
import { useI18n, getTranslator } from "./index";
function useTranslator() { return getTranslator(); }

export interface RichMessageProps {
	/** 消息键（或原始模板字符串，若 key 不在目录中则直接作为模板渲染） */
	id: string;
	params?: Record<string, unknown>;
	/** 白名单标签 -> React 元素工厂；未声明的标签降级为纯文本，不拼 HTML */
	tags?: Record<string, (chunks: ReactNode[]) => ReactNode>;
	fallback?: string;
}

/** 把格式化结果中的 React 节点原样保留、字符串拼接；formatMessageRich 返回的嵌套数组展平处理。 */
export function RichMessage({ id, params, tags, fallback }: RichMessageProps): ReactElement {
	const { locale, t } = useI18n();
	const translator = useTranslator();
	const template = translator.has(id) ? undefined : fallback;
	const msgText = translator.has(id) ? null : (fallback ?? id);

	const tagFns: Record<string, (chunks: Array<string | ReactNode>) => ReactNode> = {};
	if (tags) {
		for (const [name, fn] of Object.entries(tags)) {
			tagFns[name] = (chunks) => fn(chunks as ReactNode[]);
		}
	}

	let parts: Array<string | ReactNode>;
	if (translator.has(id)) {
		parts = translator.rich<ReactNode>(id as MessageKey, tagFns, params);
	} else if (msgText !== null) {
		parts = formatMessageRich(locale, msgText, tagFns, params);
	} else {
		parts = [t(id as MessageKey, params)];
	}

	return (
		<>
			{parts.map((part, i) =>
				typeof part === "string" ? <Fragment key={i}>{part}</Fragment> : <Fragment key={i}>{part}</Fragment>,
			)}
		</>
	);
}
