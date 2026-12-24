import { useEffect, useState } from "react";
import type { AttachmentOcrResult } from "@app/protocol";
import { errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { attachmentRawUrl, transcribeAttachment } from "./attachments";
import { ImageAnnotationEditor } from "./ImageAnnotationEditor";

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
	const label = name || path.split("/").pop() || "图片";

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
			notify(result.cached ? "OCR 结果来自缓存" : "OCR / 视觉转写完成", "ok");
		} catch (err) {
			setOcrError(errorText(err));
			notify(`OCR 失败：${errorText(err)}`, "error");
		} finally {
			setOcrBusy(false);
		}
	};

	const copyOcr = async () => {
		if (!ocr) return;
		try {
			await navigator.clipboard.writeText(ocr.text);
			notify("已复制 OCR 结果", "ok");
		} catch (error) {
			notify(`复制 OCR 结果失败：${errorText(error)}（请手动选中文本复制）`, "error");
		}
	};

	const insertOcr = () => {
		if (!ocr) return;
		onInsertText(ocr.text);
		notify("已插入到输入框", "ok");
	};

	const saveAnnotated = async (dataUrl: string) => {
		setSavingAnnotated(true);
		try {
			const base = label.replace(/\.[^.]+$/, "") || "image";
			await onSaveAnnotated(dataUrl, `annotated-${base}.png`);
			notify("已保存标注图片并加入引用", "ok");
			setMode("preview");
		} catch (err) {
			notify(`保存标注图片失败：${errorText(err)}`, "error");
		} finally {
			setSavingAnnotated(false);
		}
	};

	return (
		<Modal
			title="附件预览"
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
						{ocrBusy ? "OCR 转写中…" : ocr ? "重新 OCR" : "OCR / 视觉转写"}
					</button>
					<button type="button" className="btn sm" disabled={savingAnnotated} onClick={() => setMode("annotate")}>
						<Icon name="edit" size={12} />
						标注
					</button>
					<span className="attachment-foot-path" title={path}>
						{path}
					</span>
					<button type="button" className="btn sm" onClick={onClose}>
						关闭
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
						<div className="attachment-hint">可点击「标注」在图片上圈画，或点击「OCR / 视觉转写」提取图内文字。</div>
					)}
				</div>

				{(ocr || ocrError || ocrBusy) && (
					<div className="attachment-ocr-panel">
						{ocrBusy && (
							<div className="attachment-ocr-loading">
								<Icon name="spinner" size={13} className="spin" />
								<span>正在调用视觉模型转写图片…</span>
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
									<span>OCR / 视觉转写结果</span>
									<span className="attachment-ocr-model">{ocr.model}</span>
									<button type="button" className="btn sm" onClick={() => void copyOcr()}>
										<Icon name="copy" size={11} />
										复制
									</button>
									<button type="button" className="btn sm" onClick={insertOcr}>
										<Icon name="upload" size={11} />
										插入输入框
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
