import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileContent } from "@app/protocol";
import { api, errorText } from "../../api";
import { copyTextDetailed } from "../../clipboard";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { Slot } from "../../slots";
import { basenamePosix, formatBytes } from "../../format";
import {
	lineRangeSuffix,
	normalizeLineRanges,
	type ComposerRefRange,
} from "../chat/composer-refs";
import { defaultPreviewMode, FilePreviewBody, supportsRichPreview, type PreviewMode } from "./FilePreviewBody";
import { useI18n } from "../../i18n";
import { RichMessage } from "../../i18n/RichMessage";

export interface FilePreviewPaneProps {
	workspaceId: string;
	path: string;
	/** Back to the file list (inline pane). */
	onClose: () => void;
	onSaved?: () => void;
	/** "引用到对话" for selected lines: inserts an atomic `@path#L3-L5` reference into the chat composer. */
	onReferenceLines?: (path: string, ranges: ComposerRefRange[]) => void;
	/** Resolve a missing workspace-relative reference (basename / partial path) to a unique existing file. */
	onResolveMissing?: (path: string) => Promise<{ path: string; rel?: string } | null>;
	/** Replace the preview target after `onResolveMissing` succeeds. */
	onPathResolved?: (target: { path: string; rel?: string }) => void;
}

/**
 * Inline file preview / editor rendered inside the right sidebar files tab (replaces the file tree while open).
 * Source view supports line selection (click / Shift+click) with "引用到对话" (`@path#L3-L5`); the header
 * fullscreen button opens the same view and state in a large dialog.
 */
export function FilePreviewPane({
	workspaceId,
	path,
	onClose,
	onSaved,
	onReferenceLines,
	onResolveMissing,
	onPathResolved,
}: FilePreviewPaneProps) {
	const { t, locale } = useI18n();
	const [file, setFile] = useState<FileContent | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [mode, setMode] = useState<PreviewMode>("code");
	const [draft, setDraft] = useState("");
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [fullscreen, setFullscreen] = useState(false);
	/** Selected source lines (1-based) + range anchor for Shift+click. */
	const [selectedLines, setSelectedLines] = useState<Set<number>>(new Set());
	const [anchorLine, setAnchorLine] = useState<number | null>(null);
	const loadSeq = useRef(0);
	const resolveMissingRef = useRef(onResolveMissing);
	resolveMissingRef.current = onResolveMissing;
	const pathResolvedRef = useRef(onPathResolved);
	pathResolvedRef.current = onPathResolved;

	const load = useCallback(async () => {
		const seq = ++loadSeq.current;
		setLoading(true);
		setError(null);
		setNotice(null);
		setSelectedLines(new Set());
		setAnchorLine(null);
		try {
			const content = await api.get<FileContent>(`/api/workspaces/${workspaceId}/fs/file?path=${encodeURIComponent(path)}`);
			if (seq !== loadSeq.current) return;
			setFile(content);
			setDraft(content.content ?? "");
			setMode(defaultPreviewMode(path, content.kind));
		} catch (err) {
			if (seq !== loadSeq.current) return;
			const resolver = resolveMissingRef.current;
			if (resolver) {
				try {
					const target = await resolver(path);
					if (seq !== loadSeq.current) return;
					if (target && target.path !== path) {
						pathResolvedRef.current?.(target);
						return;
					}
				} catch {
					// fall through to the original read error
				}
			}
			if (seq !== loadSeq.current) return;
			setError(errorText(err));
			setFile(null);
		} finally {
			if (seq === loadSeq.current) setLoading(false);
		}
	}, [workspaceId, path]);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		setFullscreen(false);
	}, [path, workspaceId]);

	const dirty = file?.kind === "text" && !file.truncated && draft !== (file.content ?? "");
	const canEdit = file?.kind === "text" && !file.truncated;
	const rich = supportsRichPreview(path);
	const selectionEnabled = file?.kind === "text" && mode === "code";
	const ranges = useMemo(() => normalizeLineRanges(selectedLines), [selectedLines]);
	const selectedCount = useMemo(() => ranges.reduce((sum, r) => sum + (r.end - r.start + 1), 0), [ranges]);

	const toggleLine = useCallback(
		(line: number, extend: boolean) => {
			setSelectedLines((prev) => {
				const next = new Set(prev);
				if (extend && anchorLine !== null) {
					const [a, b] = anchorLine <= line ? [anchorLine, line] : [line, anchorLine];
					for (let i = a; i <= b; i++) next.add(i);
					return next;
				}
				if (next.has(line)) next.delete(line);
				else next.add(line);
				return next;
			});
			setNotice(null);
			if (!extend) setAnchorLine(line);
		},
		[anchorLine],
	);

	/** Drag across lines: replace the selection with the contiguous range start..end. */
	const dragSelect = useCallback((start: number, end: number) => {
		const next = new Set<number>();
		for (let i = Math.max(1, start); i <= end; i++) next.add(i);
		setSelectedLines(next);
		setAnchorLine(start);
		setNotice(null);
	}, []);

	const clearSelection = useCallback(() => {
		setSelectedLines(new Set());
		setAnchorLine(null);
	}, []);

	const copySelectedLines = useCallback(async () => {
		const lines = draft.split("\n");
		const picked: string[] = [];
		for (const range of ranges) {
			for (let i = range.start; i <= range.end; i++) picked.push(lines[i - 1] ?? "");
		}
		if (picked.length === 0) return;
		const copied = await copyTextDetailed(picked.join("\n"));
		setNotice(copied.ok ? t("files.preview.copiedLines", { count: picked.length }) : t("files.copy.failed", { error: copied.error ?? t("files.copy.accessDenied") }));
	}, [draft, ranges, locale]);

	const save = async () => {
		setSaving(true);
		setError(null);
		try {
			await api.put(`/api/workspaces/${workspaceId}/fs/file`, { path, content: draft });
			await load();
			setNotice(t("files.preview.saved"));
			onSaved?.();
		} catch (err) {
			setError(errorText(err));
		} finally {
			setSaving(false);
		}
	};

	const switchMode = (next: PreviewMode) => {
		if (next === "edit" && !canEdit) return;
		setMode(next);
		setNotice(null);
	};

	const download = () => {
		const a = document.createElement("a");
		a.href = `/api/workspaces/${workspaceId}/fs/download?path=${encodeURIComponent(path)}`;
		a.download = basenamePosix(path);
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
	};

	const bodyMode: PreviewMode = canEdit ? mode : mode === "edit" ? "code" : mode;
	const selectionProp = selectionEnabled ? { selected: selectedLines, onToggle: toggleLine, onDragSelect: dragSelect } : undefined;

	const modeTabs =
		file && file.kind === "text" ? (
			<div className="tabs">
				{rich && (
					<button type="button" className={`tab${mode === "preview" ? " active" : ""}`} onClick={() => switchMode("preview")}>
						{t("files.preview.tabPreview")}
					</button>
				)}
				<button type="button" className={`tab${mode === "code" ? " active" : ""}`} onClick={() => switchMode("code")}>
					{t("files.preview.tabSource")}
				</button>
				<button
					type="button"
					className={`tab${mode === "edit" ? " active" : ""}`}
					disabled={!canEdit}
					data-tip={canEdit ? t("files.preview.edit") : t("files.preview.readOnly")}
					onClick={() => switchMode("edit")}
				>
					{t("files.preview.edit")}{dirty ? " *" : ""}
				</button>
			</div>
		) : null;

	const saveButton =
		canEdit && mode === "edit" ? (
			<button type="button" className="btn sm primary" disabled={!dirty || saving} onClick={() => void save()}>
				<Icon name="save" size={12} /> {saving ? t("files.preview.saving") : t("files.preview.save")}
			</button>
		) : null;

	const selectionBar =
		selectionEnabled && selectedCount > 0 ? (
			<div className="line-selection-bar" role="status">
				<Icon name="list" size={12} />
				<span className="line-selection-text">
					<RichMessage id="files.preview.selectedLines" params={{ count: selectedCount }} tags={{ strong: (chunks) => <strong>{chunks}</strong> }} />
					<span className="mono line-selection-range">{lineRangeSuffix(ranges)}</span>
				</span>
				<span className="spacer" />
				<button type="button" className="btn sm" onClick={() => void copySelectedLines()}>
					<Icon name="copy" size={11} /> {t("files.preview.copy")}
				</button>
				<button type="button" className="btn sm" onClick={clearSelection}>
					<Icon name="x" size={11} /> {t("files.preview.clear")}
				</button>
				{onReferenceLines && (
					<button type="button" className="btn sm primary" onClick={() => onReferenceLines(path, ranges)}>
						<Icon name="at" size={11} /> {t("files.referenceToChat")}
					</button>
				)}
			</div>
		) : null;

	const draftChange = (value: string) => {
		setDraft(value);
		setNotice(null);
	};

	return (
		<div className="right-preview">
			<div className="right-preview-head">
				<button type="button" className="icon-btn sm" data-tip={t("files.preview.back")} aria-label={t("files.preview.backToList")} onClick={onClose}>
					<Icon name="chevron-left" size={13} />
				</button>
				<Icon name="file-text" size={13} />
				<span className="right-preview-name mono" data-tip={basenamePosix(path)}>
					{basenamePosix(path)}
				</span>
				<button
					type="button"
					className="icon-btn sm"
					data-tip={t("files.preview.fullscreen")}
					aria-label={t("files.preview.fullscreenPreview")}
					disabled={!file}
					onClick={() => setFullscreen(true)}
				>
					<Icon name="maximize" size={12} />
				</button>
				<button type="button" className="icon-btn sm" data-tip={t("files.preview.download")} aria-label={t("files.preview.download")} onClick={download}>
					<Icon name="download" size={12} />
				</button>
			</div>

			{file && (
				<div className="right-preview-tools">
					{modeTabs}
					<span className="spacer" />
					<Slot slot="file.preview.toolbar" />
					{saveButton}
				</div>
			)}

			{(file || loading) && (
				<div className="right-preview-meta mono">
					{loading
						? t("files.preview.loadingFile")
						: file
							? [file.kind === "text" ? t("files.preview.metaLines", { count: draft.split("\n").length }) : "", formatBytes(file.size), notice ?? "", selectionEnabled ? t("files.preview.selectionHint") : ""].filter(Boolean).join(" · ")
							: ""}
				</div>
			)}

			{selectionBar}

			<div className="right-preview-body">
				{error && (
					<div className="error-banner" style={{ margin: 10 }}>
						<Icon name="x" size={13} />
						<span className="grow">{error}</span>
					</div>
				)}
				{file?.truncated && (
					<div className="notice-info" style={{ margin: "8px 10px 0", fontSize: 11.5 }}>
						{t("files.preview.truncatedNotice")}
					</div>
				)}
				{file && !loading && (
					<FilePreviewBody
						key={`${path}:${file.size}`}
						file={file}
						path={path}
						mode={bodyMode}
						draft={draft}
						onDraftChange={draftChange}
						selection={selectionProp}
					/>
				)}
			</div>

			{fullscreen && file && (
				<Modal
					className="file-fullscreen-modal"
					size="xl"
					flushBody
					title={
						<span className="row" style={{ gap: 6 }}>
							<Icon name="file-text" size={14} /> {basenamePosix(path)}
						</span>
					}
					meta={<span className="mono">{path}</span>}
					onClose={() => setFullscreen(false)}
				>
					<div className="file-fullscreen-body">
						<div className="file-fullscreen-tools">
							{modeTabs}
							<span className="spacer" />
							{saveButton}
							<button type="button" className="btn sm ghost" aria-label={t("files.preview.exitFullscreen")} onClick={() => setFullscreen(false)}>
								<Icon name="maximize" size={12} /> {t("files.preview.exitFullscreen")}
							</button>
						</div>
						{selectionBar}
						<div className="file-fullscreen-content">
							{error && (
								<div className="error-banner" style={{ margin: 10 }}>
									<Icon name="x" size={13} />
									<span className="grow">{error}</span>
								</div>
							)}
							{file.truncated && (
								<div className="notice-info" style={{ margin: "8px 12px 0", fontSize: 11.5 }}>
									{t("files.preview.truncatedNotice")}
								</div>
							)}
							<FilePreviewBody
								key={`fs:${path}:${file.size}`}
								file={file}
								path={path}
								mode={bodyMode}
								draft={draft}
								onDraftChange={draftChange}
								selection={selectionProp}
							/>
						</div>
					</div>
				</Modal>
			)}
		</div>
	);
}
