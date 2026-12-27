import { createContext, useContext, useState } from "react";
import { api } from "../../api";
import { Icon } from "../../components/Icon";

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
				setHint("已结束或暂不支持");
				setTimeout(() => setHint(null), 2000);
			}
		} catch {
			setHint("关闭失败");
			setTimeout(() => setHint(null), 2000);
		} finally {
			setPending(false);
		}
	};

	const label = pending ? "关闭中…" : hint ? hint : "关闭 bash";
	if (compact) {
		return (
			<button
				type="button"
				className="tool-detail-open bash-close-btn"
				title="只终止这条 bash 命令（杀掉整个进程树），不影响当前对话继续"
				aria-label="关闭 bash"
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
			title="只终止这条 bash 命令（杀掉整个进程树），不影响当前对话继续"
			aria-label="关闭 bash"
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
