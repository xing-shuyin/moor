import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import {
	createRefTokenElement,
	focusEditorEnd,
	insertRefToken,
	rememberEditorCaret,
	insertTextAtCaret,
	makeComposerRef,
	makeLineRef,
	makeConversationRef,
	normalizeEmptyEditor,
	refIdsInEditor,
	refKey,
	removeRefTokenFromEditor,
	serializeEditor,
	type ComposerRef,
} from "./composer-refs";
import { parseTextRefs, type TextRef } from "./text-refs";
import { useI18n } from "../../i18n";

function refForParsed(parsed: TextRef): ComposerRef | null {
	if (parsed.kind === "conversation") return makeConversationRef(parsed.path.slice("conv:".length));
	if (parsed.kind === "lines" && parsed.ranges?.length) return makeLineRef(parsed.path, parsed.ranges);
	return makeComposerRef(parsed.path, parsed.kind === "dir" ? "dir" : "file");
}

function refsFromText(text: string): ComposerRef[] {
	return parseTextRefs(text)
		.map(refForParsed)
		.filter((ref): ref is ComposerRef => ref !== null);
}

/** Build the contenteditable DOM from the original message text: text nodes + atomic reference tokens. */
function writeEditor(editor: HTMLElement, text: string, refs: readonly ComposerRef[]): void {
	editor.innerHTML = "";
	const parsed = parseTextRefs(text);
	let cursor = 0;
	parsed.forEach((piece, index) => {
		const ref = refs[index];
		if (!ref) return;
		if (piece.start > cursor) editor.appendChild(document.createTextNode(text.slice(cursor, piece.start)));
		editor.appendChild(createRefTokenElement(ref));
		cursor = piece.end;
	});
	if (cursor < text.length) editor.appendChild(document.createTextNode(text.slice(cursor)));
}

export interface UserMessageEditorProps {
	initialText: string;
	/** Clicking a reference tag/token previews the file in the right sidebar. */
	onPreviewFile?: (path: string) => void;
	/** Uploads files to `.app/uploads/` and returns references to insert (paperclip / paste). */
	onUploadFiles?: (files: File[]) => Promise<ComposerRef[]>;
	onCancel: () => void;
	/** Called with the serialized text (references as `@path` / `@path#L3-L5`) — existing refs are preserved. */
	onSubmit: (text: string) => void;
}

/**
 * Rich editor for "编辑并重问": existing `@path` references (including uploaded attachments) become atomic
 * tokens + removable tags, and new attachments can be added with the paperclip button or Ctrl+V paste.
 */
export function UserMessageEditor({ initialText, onPreviewFile, onUploadFiles, onCancel, onSubmit }: UserMessageEditorProps) {
	const { t } = useI18n();
	const editorRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [refs, setRefs] = useState<ComposerRef[]>(() => refsFromText(initialText));
	const refsRef = useRef(refs);
	refsRef.current = refs;
	const [plainText, setPlainText] = useState(initialText);
	const [uploading, setUploading] = useState(false);
	const initialised = useRef(false);

	useEffect(() => {
		const editor = editorRef.current;
		if (!editor || initialised.current) return;
		initialised.current = true;
		writeEditor(editor, initialText, refsRef.current);
		focusEditorEnd(editor);
		setPlainText(serializeEditor(editor));
	}, [initialText]);

	const sync = useCallback(() => {
		const editor = editorRef.current;
		if (!editor) return;
		normalizeEmptyEditor(editor);
		const ids = refIdsInEditor(editor);
		setRefs((prev) => {
			const next = prev.filter((ref) => ids.has(ref.id));
			return next.length === prev.length ? prev : next;
		});
		setPlainText(serializeEditor(editor));
	}, []);

	const addRefs = useCallback((items: ComposerRef[]) => {
		const editor = editorRef.current;
		if (!editor) return;
		const added: ComposerRef[] = [];
		for (const ref of items) {
			const key = refKey(ref);
			if (refsRef.current.some((r) => refKey(r) === key)) continue;
			if (added.some((r) => refKey(r) === key)) continue;
			if (insertRefToken(editor, ref)) added.push(ref);
		}
		if (added.length > 0) {
			refsRef.current = [...refsRef.current, ...added];
			setRefs(refsRef.current);
			setPlainText(serializeEditor(editor));
		}
	}, []);

	const removeRef = useCallback(
		(id: string) => {
			const editor = editorRef.current;
			if (!editor) return;
			removeRefTokenFromEditor(editor, id);
			sync();
			editor.focus();
		},
		[sync],
	);

	const previewRef = useCallback(
		(ref: ComposerRef) => {
			if (ref.kind === "file" || ref.kind === "lines") onPreviewFile?.(ref.path);
		},
		[onPreviewFile],
	);

	const upload = useCallback(
		async (files: File[]) => {
			if (!onUploadFiles || files.length === 0) return;
			setUploading(true);
			try {
				const added = await onUploadFiles(files);
				addRefs(added);
			} finally {
				setUploading(false);
			}
		},
		[onUploadFiles, addRefs],
	);

	const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
		const files = Array.from(event.clipboardData?.files ?? []);
		if (files.length > 0) {
			event.preventDefault();
			if (onUploadFiles) void upload(files);
			return;
		}
		const text = event.clipboardData?.getData("text/plain") ?? "";
		event.preventDefault();
		const editor = editorRef.current;
		if (editor && text) {
			insertTextAtCaret(editor, text);
			sync();
		}
	};

	const handleEditorClick = (event: React.MouseEvent<HTMLDivElement>) => {
		const token = (event.target as HTMLElement).closest?.(".ref-token") as HTMLElement | null;
		if (!token) return;
		const ref = refsRef.current.find((r) => r.id === token.dataset.refId);
		if (ref) previewRef(ref);
	};

	const submit = () => {
		const editor = editorRef.current;
		const text = (editor ? serializeEditor(editor) : "").trim();
		if (!text) return;
		onSubmit(text);
	};

	return (
		<div className="msg-edit-box">
			{refs.length > 0 && (
				<div className="composer-refs">
					{refs.map((ref) => (
						<span key={ref.id} className={`composer-ref-tag kind-${ref.kind}`}>
							<button
								type="button"
								className="ref-tag-main"
								data-tip={ref.kind === "file" || ref.kind === "lines" ? t("chat.editor.preview") : ref.kind === "dir" ? t("chat.editor.folder") : t("chat.editor.reference")}
								title={ref.path}
								onClick={() => previewRef(ref)}
							>
								<Icon
									name={ref.kind === "dir" ? "folder" : ref.kind === "lines" ? "list" : "file-text"}
									size={11}
								/>
								<span className="ref-tag-label">{ref.label}</span>
							</button>
							<button
								type="button"
								className="ref-tag-remove"
								data-tip={t("chat.editor.remove")}
								aria-label={t("chat.editor.removeRefAria")}
								onClick={() => removeRef(ref.id)}
							>
								<Icon name="x" size={10} />
							</button>
						</span>
					))}
				</div>
			)}
			<div
				ref={editorRef}
				className="composer-editor msg-edit-editor"
				contentEditable
				suppressContentEditableWarning
				role="textbox"
				aria-multiline="true"
				aria-label={t("chat.editor.aria")}
				data-placeholder={t("chat.editor.placeholder")}
				onInput={sync}
				onBlur={() => {
					const editor = editorRef.current;
					if (editor) rememberEditorCaret(editor);
				}}
				onClick={handleEditorClick}
				onPaste={handlePaste}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
						event.preventDefault();
						submit();
					} else if (event.key === "Enter" && event.shiftKey && !event.nativeEvent.isComposing) {
						event.preventDefault();
						const editor = editorRef.current;
						if (editor) {
							insertTextAtCaret(editor, "\n");
							sync();
						}
					} else if (event.key === "Escape") {
						event.preventDefault();
						onCancel();
					}
				}}
			/>
			<div className="msg-edit-tools">
				<button
					type="button"
					className="icon-btn sm"
					data-tip={t("chat.editor.addAttachment")}
					aria-label={t("chat.editor.addAttachment")}
					disabled={uploading || !onUploadFiles}
					onClick={() => fileInputRef.current?.click()}
				>
					{uploading ? <Icon name="spinner" size={13} className="spin" /> : <Icon name="paperclip" size={13} />}
				</button>
				<input
					ref={fileInputRef}
					type="file"
					multiple
					style={{ display: "none" }}
					onChange={(event) => {
						const files = Array.from(event.target.files ?? []);
						event.target.value = "";
						if (files.length > 0) void upload(files);
					}}
				/>
				<span className="hint">{t("chat.editor.hint")}</span>
				<span className="spacer" />
				<button type="button" className="btn sm" onClick={onCancel}>
					{t("common.cancel")}
				</button>
				<button type="button" className="btn sm primary" disabled={!plainText.trim() || uploading} onClick={submit}>
					<Icon name="send" size={11} /> {t("chat.editor.resend")}
				</button>
			</div>
		</div>
	);
}
