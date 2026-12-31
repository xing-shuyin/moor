import { createContext, useContext, useState } from "react";
import { api } from "../../api";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

/** 提供当前对话 ID，供深层工具卡片直接发起「关闭单条 bash」请求。 */
export const ChatConversationIdContext = createContext<string | undefined>(undefined);

/**
 * 关闭正在运行的 bash 按钮：只终止这一条 bash 进程树，不中断整个对话。
 * 用于工具详情状态栏与运行中胶囊旁；胶囊场景调用方自行包在合适的容器里。
 */
export function BashCloseButton({
	callId,
	running,
	compact = false,
}: {
	callId: string;
	running: boolean;
	compact?: boolean;
}) {
	const { t } = useI18n();
	const conversationId = useContext(ChatConversationIdContext);
	const [pending, setPending] = useState(false);
	const [hint, setHint] = useState<string | null>(null);

	if (!conversationId || !running) return null;

	const handleClose = async () => {
		if (pending) return;
		setPending(true);
		setHint(null);
		try {
			const res = await api.post<{ ok: boolean }>(
				`/api/conversations/${encodeURIComponent(conversationId)}/bash/${encodeURIComponent(callId)}/cancel`,
			);
			if (!res.ok) {
				setHint(t("chat.bashClose.alreadyEnded"));
				setTimeout(() => setHint(null), 2000);
			}
		} catch {
			setHint(t("chat.bashClose.failed"));
			setTimeout(() => setHint(null), 2000);
		} finally {
			setPending(false);
		}
	};

	const label = pending ? t("chat.bashClose.closing") : hint ? hint : t("chat.bashClose.label");
	if (compact) {
		return (
			<button
				type="button"
				className="tool-detail-open bash-close-btn"
				title={t("chat.bashClose.tip")}
				aria-label={t("chat.bashClose.label")}
				disabled={pending}
				onClick={(e) => {
					e.stopPropagation();
					void handleClose();
				}}
			>
				<Icon name="stop" size={10} /> {label}
			</button>
		);
	}

	return (
		<button
			type="button"
			className="tool-detail-open bash-close-btn"
			title={t("chat.bashClose.tip")}
			aria-label={t("chat.bashClose.label")}
			disabled={pending}
			onClick={(e) => {
				e.stopPropagation();
				void handleClose();
			}}
		>
			<Icon name="stop" size={11} /> {label}
		</button>
	);
}
