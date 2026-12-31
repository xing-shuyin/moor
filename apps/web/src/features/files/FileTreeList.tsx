import { useEffect, useRef, type ReactNode } from "react";
import type { FsEntry } from "@app/protocol";
import { ContextMenu } from "../../context-menu";
import { Icon } from "../../components/Icon";
import type { FileTreeController } from "./useFileTree";
import { useI18n } from "../../i18n";

function InlineInput({
	value,
	onChange,
	onSubmit,
	onCancel,
	placeholder,
}: {
	value: string;
	onChange: (value: string) => void;
	onSubmit: () => void;
	onCancel: () => void;
	placeholder?: string;
}) {
	const ref = useRef<HTMLInputElement>(null);
	const doneRef = useRef(false);
	useEffect(() => {
		ref.current?.focus();
		ref.current?.select();
	}, []);
	const finish = (submit: boolean) => {
		if (doneRef.current) return;
		doneRef.current = true;
		if (submit) onSubmit();
		else onCancel();
	};
	return (
		<input
			ref={ref}
			className="file-inline-input"
			value={value}
			placeholder={placeholder}
			spellCheck={false}
			onChange={(e) => onChange(e.target.value)}
			onBlur={() => finish(true)}
			onKeyDown={(e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					finish(true);
				} else if (e.key === "Escape") {
					e.preventDefault();
					finish(false);
				}
			}}
			onClick={(e) => e.stopPropagation()}
			onContextMenu={(e) => e.stopPropagation()}
		/>
	);
}

function entryIcon(kind: FsEntry["kind"]): string {
	if (kind === "dir") return "folder";
	if (kind === "drive") return "drive";
	return "file-text";
}

export interface FileTreeListProps {
	tree: FileTreeController;
	selectedPath?: string | null;
	onActivateFile: (entry: FsEntry) => void;
	showParent?: boolean;
	/** Extra element rendered at the top of the list (e.g. path bar + toolbar). */
	header?: ReactNode;
	emptyText?: string;
}

/**
 * File list shared by the right file manager: inline create/rename inputs, context menus
 * (including right-click on empty space) and hidden upload input.
 */
export function FileTreeList({ tree, selectedPath, onActivateFile, showParent = true, header, emptyText }: FileTreeListProps) {
	const { t } = useI18n();
	const parentDir = tree.parentDir;
	return (
		<>
			{header}
			<div
				className="file-tree-list"
				onContextMenu={(e) => {
					if (e.target === e.currentTarget) tree.openListMenu(e);
				}}
			>
				{tree.error && (
					<div className="error-banner" style={{ fontSize: 11.5, margin: 4 }}>
						{tree.error}
					</div>
				)}
				{showParent && parentDir !== null && (
					<button
						type="button"
						className="file-row"
						data-tip={t("files.tree.backParent")}
						onClick={() => tree.enterDir(parentDir)}
						onContextMenu={(e) => tree.openContextMenu(e, { kind: "dir", path: parentDir, name: ".." })}
					>
						<span className="ico dir">
							<Icon name="folder" size={14} />
						</span>
						<span className="fname">..</span>
					</button>
				)}
				{tree.loading && tree.entries.length === 0 && <div className="sidebar-empty">{t("files.common.loading")}</div>}
				{!tree.loading && !tree.error && tree.entries.length === 0 && !tree.creating && (
					<div className="sidebar-empty">{emptyText ?? t("files.tree.emptyDir")}</div>
				)}
				{tree.entries.map((entry) => {
					if (tree.renamingPath === entry.path) {
						return (
							<div key={entry.path} className="file-row">
								<span className={`ico ${entry.kind !== "file" ? "dir" : ""}`}>
									<Icon name={entryIcon(entry.kind)} size={14} />
								</span>
								<InlineInput
									value={tree.renameDraft}
									onChange={tree.setRenameDraft}
									onSubmit={() => void tree.submitRename()}
									onCancel={tree.cancelRename}
								/>
							</div>
						);
					}
					const target = {
						kind: entry.kind,
						path: entry.path,
						name: entry.name,
						...(entry.rel !== undefined ? { rel: entry.rel } : {}),
					} as const;
					const cut = tree.clipboard?.path === entry.path && tree.clipboard.cut;
					const selected = selectedPath === entry.path;
					const activate = () => (entry.kind !== "file" ? tree.enterDir(entry.path) : onActivateFile(entry));
					return (
						<div
							key={entry.path}
							role="button"
							tabIndex={0}
							className={`file-row${selected ? " selected" : ""}${cut ? " cut" : ""}${entry.hidden ? " hidden-entry" : ""}`}
							title={entry.path}
							onClick={activate}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									activate();
								}
							}}
							onContextMenu={(e) => tree.openContextMenu(e, target)}
						>
							<span className={`ico ${entry.kind !== "file" ? "dir" : ""}`}>
								<Icon name={entryIcon(entry.kind)} size={14} />
							</span>
							<span className="fname">{entry.name}</span>
							<span className="row-actions">
								{tree.canReference && (
									<button
										type="button"
										className="icon-btn sm"
										data-tip={t("files.tree.reference")}
										aria-label={t("files.referenceToChat")}
										onClick={(e) => {
											e.stopPropagation();
											tree.referenceTarget(target);
										}}
									>
										<Icon name="at" size={12} />
									</button>
								)}
								<button
									type="button"
									className="icon-btn sm"
									data-tip={t("files.tree.copyPathTip")}
									aria-label={t("files.tree.copyFilePath")}
									onClick={(e) => {
										e.stopPropagation();
										tree.copyTargetPath(target);
									}}
								>
									<Icon name="copy" size={11} />
								</button>
							</span>
						</div>
					);
				})}
				{tree.creating && (
					<div className="file-row">
						<span className={`ico ${tree.creating.kind === "dir" ? "dir" : ""}`}>
							<Icon name={tree.creating.kind === "dir" ? "folder" : "file-text"} size={14} />
						</span>
						<InlineInput
							value={tree.createDraft}
							onChange={tree.setCreateDraft}
							onSubmit={() => void tree.submitCreate()}
							onCancel={tree.cancelCreate}
							placeholder={tree.creating.kind === "dir" ? t("files.tree.newFolderPlaceholder") : t("files.tree.newFilePlaceholder")}
						/>
					</div>
				)}
			</div>
			<input ref={tree.fileInputRef} type="file" multiple style={{ display: "none" }} onChange={(e) => void tree.handleUploadPicked(e)} />
			{/* Fallback for browsers without `showDirectoryPicker`: <input webkitdirectory> yields files only. */}
			<input
				ref={tree.folderInputRef}
				type="file"
				multiple
				style={{ display: "none" }}
				{...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
				onChange={(e) => void tree.handleUploadFolderPicked(e)}
			/>
			<ContextMenu state={tree.menu} onClose={tree.closeMenu} />
		</>
	);
}
