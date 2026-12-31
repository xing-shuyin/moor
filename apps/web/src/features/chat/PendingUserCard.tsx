import { useEffect, useState } from "react";
import type { PendingUserMessage } from "@app/protocol";
import { Icon } from "../../components/Icon";
import { attachmentRawUrl, isImageAttachmentPath } from "../attachments/attachments";
import { ImageLightbox } from "../attachments/ImageLightbox";
import { MessageText } from "./text-refs";
import { useI18n } from "../../i18n";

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
	const { t } = useI18n();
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
						{isSteer ? t("chat.pending.steerTag") : t("chat.pending.queueTag")}
					</span>
					<span className="pending-card-note">
						{isSteer ? t("chat.pending.steerNote") : t("chat.pending.queueNote")}
					</span>
					<div className="pending-card-actions">
						<button
							type="button"
							className="pending-card-btn withdraw"
							disabled={busy}
							data-tip={t("chat.pending.withdrawTip")}
							aria-label={isSteer ? t("chat.pending.withdrawSteerAria") : t("chat.pending.withdrawQueueAria")}
							onClick={onWithdraw}
						>
							<Icon name="undo" size={13} />
							<span>{t("chat.pending.withdraw")}</span>
						</button>
						<button
							type="button"
							className={`pending-card-btn delete${armedDelete ? " armed" : ""}`}
							disabled={busy}
							data-tip={armedDelete ? t("chat.pending.confirmDeleteTip") : t("chat.pending.deleteTip")}
							aria-label={armedDelete ? t("chat.pending.confirmDeleteAria") : isSteer ? t("chat.pending.deleteSteerAria") : t("chat.pending.deleteQueueAria")}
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
							<span>{armedDelete ? t("chat.pending.confirmDelete") : t("chat.pending.delete")}</span>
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
									alt={img.name || t("chat.file.image")}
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
