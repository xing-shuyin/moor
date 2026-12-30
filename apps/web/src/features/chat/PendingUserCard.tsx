import { useEffect, useState } from "react";
import type { PendingUserMessage } from "@app/protocol";
import { Icon } from "../../components/Icon";
import { attachmentRawUrl, isImageAttachmentPath } from "../attachments/attachments";
import { ImageLightbox } from "../attachments/ImageLightbox";
import { MessageText } from "./text-refs";

export interface PendingUserCardProps {
	item: PendingUserMessage;
	workspaceId?: string;
	busy?: boolean;
	onWithdraw: () => void;
	onDelete: () => void;
	onPreviewFile?: (path: string) => void;
	onOpenConversation?: (conversationId: string) => void;
}

/**
 * Compact card for a user message waiting in the queue / steer buffer.
 * Shows inline image thumbnails + clickable `@ref` chips, and offers withdraw-to-composer / delete.
 */
export function PendingUserCard({
	item,
	workspaceId,
	busy = false,
	onWithdraw,
	onDelete,
	onPreviewFile,
	onOpenConversation,
}: PendingUserCardProps) {
	const [armedDelete, setArmedDelete] = useState(false);
	useEffect(() => {
		if (!armedDelete) return;
		const timer = window.setTimeout(() => setArmedDelete(false), 3000);
		return () => window.clearTimeout(timer);
	}, [armedDelete]);

	const isSteer = item.mode === "steer";
	const images = (item.attachments ?? []).filter((a) => a.kind === "image" || isImageAttachmentPath(a.path));

	return (
		<div className={`msg msg-user msg-pending mode-${item.mode}`} data-pending-id={item.id}>
			<div className={`pending-card ${item.mode}`}>
				<div className="pending-card-head">
					<span className={`pending-card-tag ${item.mode}`}>
						<Icon name={isSteer ? "zap" : "clock"} size={11} />
						{isSteer ? "插队" : "排队"}
					</span>
					<span className="pending-card-note">
						{isSteer ? "当前步骤完成后注入" : "本轮结束后自动发送"}
					</span>
					<div className="pending-card-actions">
						<button
							type="button"
							className="pending-card-btn withdraw"
							disabled={busy}
							data-tip="撤回到输入框（保留图片与引用）"
							aria-label={isSteer ? "撤回插队消息" : "撤回排队消息"}
							onClick={onWithdraw}
						>
							<Icon name="undo" size={13} />
							<span>撤回</span>
						</button>
						<button
							type="button"
							className={`pending-card-btn delete${armedDelete ? " armed" : ""}`}
							disabled={busy}
							data-tip={armedDelete ? "再点一次确认删除" : "删除这条消息"}
							aria-label={armedDelete ? "确认删除" : isSteer ? "删除插队消息" : "删除排队消息"}
							onClick={() => {
								if (!armedDelete) {
									setArmedDelete(true);
									return;
								}
								setArmedDelete(false);
								onDelete();
							}}
						>
							<Icon name="trash" size={13} />
							<span>{armedDelete ? "确认删除" : "删除"}</span>
						</button>
					</div>
				</div>
				<div className="pending-card-body">
					{images.length > 0 && workspaceId && (
						<div className="msg-user-images pending-card-images">
							{images.map((img) => (
								<ImageLightbox
									key={img.path}
									src={attachmentRawUrl(workspaceId, img.path)}
									alt={img.name || "图片"}
								/>
							))}
						</div>
					)}
					<div className="pending-card-text">
						<MessageText text={item.text} onPreviewFile={onPreviewFile} onOpenConversation={onOpenConversation} />
					</div>
				</div>
			</div>
		</div>
	);
}
