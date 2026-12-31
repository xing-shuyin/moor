import { useEffect, useState } from "react";
import type { AttachmentOcrResult } from "@app/protocol";
import { errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { attachmentRawUrl, transcribeAttachment } from "./attachments";
import { ImageAnnotationEditor } from "./ImageAnnotationEditor";
import { t } from "../../i18n";

export interface AttachmentPreviewModalProps {
	workspaceId: string;
	path: string;
	name?: string;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
	/** Insert plain text into the composer at the caret (e.g. OCR transcription). */
	onInsertText: (text: string) => void;
	/** Persist an annotated PNG back into `.app/uploads/` as a new attachment ref. */
	onSaveAnnotated: (dataUrl: string, sourceName: string) => Promise<void>;
}

/**
 * Attachment preview: image (with annotation editor) + OCR / vision transcription.
 * Files stay in `.app/uploads/`; OCR runs host-side via the magpie gateway (never in the engine).
 */
export function AttachmentPreviewModal({
	workspaceId,
	path,
	name,
	notify,
	onClose,
	onInsertText,
	onSaveAnnotated,
}: AttachmentPreviewModalProps) {
	const [mode, setMode] = useState<"preview" | "annotate">("preview");
	const [ocr, setOcr] = useState<AttachmentOcrResult | null>(null);
	const [ocrBusy, setOcrBusy] = useState(false);
	const [ocrError, setOcrError] = useState<string | null>(null);
	const [savingAnnotated, setSavingAnnotated] = useState(false);
	const src = attachmentRawUrl(workspaceId, path);
	const label = name || path.split("/").pop() || t("attachment.image");

	useEffect(() => {
		setMode("preview");
		setOcr(null);
		setOcrError(null);
		setOcrBusy(false);
	}, [path]);

	const runOcr = async () => {
		if (ocrBusy) return;
		setOcrBusy(true);
		setOcrError(null);
		try {
			const result = await transcribeAttachment(workspaceId, path);
			setOcr(result);
			notify(result.cached ? t("attachment.ocrCached") : t("attachment.ocrDone"), "ok");
		} catch (err) {
			setOcrError(errorText(err));
			notify(t("attachment.ocrFailed", { error: errorText(err) }), "error");
		} finally {
			setOcrBusy(false);
		}
	};

	const copyOcr = async () => {
		if (!ocr) return;
		try {
			await navigator.clipboard.writeText(ocr.text);
			notify(t("attachment.ocrCopied"), "ok");
		} catch (error) {
			notify(t("attachment.ocrCopyFailed", { error: errorText(error) }), "error");
		}
	};

	const insertOcr = () => {
		if (!ocr) return;
		onInsertText(ocr.text);
		notify(t("attachment.ocrInserted"), "ok");
	};

	const saveAnnotated = async (dataUrl: string) => {
		setSavingAnnotated(true);
		try {
			const base = label.replace(/\.[^.]+$/, "") || "image";
			await onSaveAnnotated(dataUrl, `annotated-${base}.png`);
			notify(t("attachment.saveAnnotatedDone"), "ok");
			setMode("preview");
		} catch (err) {
			notify(t("attachment.saveAnnotatedFailed", { error: errorText(err) }), "error");
		} finally {
			setSavingAnnotated(false);
		}
	};

	return (
		<Modal
			title={t("attachment.previewTitle")}
			meta={label}
			size="lg"
			onClose={onClose}
			footer={
				<div className="attachment-foot">
					<button
						type="button"
						className="btn sm"
						onClick={() => {
							if (mode === "preview") runOcr();
						}}
						disabled={ocrBusy || mode === "annotate"}
					>
						<Icon name={ocrBusy ? "spinner" : "file-text"} size={12} className={ocrBusy ? "spin" : undefined} />
						{ocrBusy ? t("attachment.ocrRunning") : ocr ? t("attachment.rerunOcr") : t("attachment.ocrButton")}
					</button>
					<button type="button" className="btn sm" disabled={savingAnnotated} onClick={() => setMode("annotate")}>
						<Icon name="edit" size={12} />
						{t("attachment.annotate")}
					</button>
					<span className="attachment-foot-path" title={path}>
						{path}
					</span>
					<button type="button" className="btn sm" onClick={onClose}>
						{t("attachment.close")}
					</button>
				</div>
			}
		>
			<div className="attachment-preview">
				<div className="attachment-stage">
					{mode === "annotate" ? (
						<ImageAnnotationEditor
							src={src}
							onCancel={() => setMode("preview")}
							onSave={saveAnnotated}
						/>
					) : (
						<img className="attachment-stage-img" src={src} alt={label} />
					)}
					{mode === "preview" && !ocr && !ocrError && (
						<div className="attachment-hint">{t("attachment.stageHint")}</div>
					)}
				</div>

				{(ocr || ocrError || ocrBusy) && (
					<div className="attachment-ocr-panel">
						{ocrBusy && (
							<div className="attachment-ocr-loading">
								<Icon name="spinner" size={13} className="spin" />
								<span>{t("attachment.ocrLoading")}</span>
							</div>
						)}
						{ocrError && (
							<div className="attachment-ocr-error" role="alert">
								<Icon name="x" size={12} />
								<span>{ocrError}</span>
							</div>
						)}
						{ocr && !ocrBusy && (
							<>
								<div className="attachment-ocr-head">
									<span>{t("attachment.ocrResultTitle")}</span>
									<span className="attachment-ocr-model">{ocr.model}</span>
									<button type="button" className="btn sm" onClick={() => void copyOcr()}>
										<Icon name="copy" size={11} />
										{t("attachment.copy")}
									</button>
									<button type="button" className="btn sm" onClick={insertOcr}>
										<Icon name="upload" size={11} />
										{t("attachment.insertIntoComposer")}
									</button>
								</div>
								<textarea className="input attachment-ocr-text" value={ocr.text} readOnly spellCheck={false} />
							</>
						)}
					</div>
				)}
			</div>
		</Modal>
	);
}
