import { useEffect, useState } from "react";
import { api } from "../../api";
import { storageKey } from "../../app-identity";
import { Icon } from "../../components/Icon";
import { basenamePosix, formatBytes } from "../../format";
import { localFilePathFromHref } from "./file-links";

function cleanRelPath(path: string): string {
	return (localFilePathFromHref(path) ?? path)
		.replace(/\\/g, "/")
		.replace(/^(\.\.\/|\.\/)+/, "");
}

function FileCardRow({
	path,
	workspaceId,
	onPreviewFile,
}: {
	path: string;
	workspaceId: string | null;
	onPreviewFile?: (path: string) => void;
}) {
	const rel = cleanRelPath(path);
	const name = basenamePosix(rel) || path;
	const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
	const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toUpperCase() : "FILE";
	const downloadUrl = workspaceId ? `/api/workspaces/${encodeURIComponent(workspaceId)}/download?path=${encodeURIComponent(rel)}` : undefined;
	const [size, setSize] = useState<number | null>(null);
	const [status, setStatus] = useState<string | null>(null);

	useEffect(() => {
		if (!workspaceId || !rel) return;
		let cancelled = false;
		api.get<{ size: number | null }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/file/stat?path=${encodeURIComponent(rel)}`)
			.then((res) => {
				if (!cancelled) setSize(res.size);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [workspaceId, rel]);

	const openLocal = async () => {
		if (!workspaceId) {
			if (downloadUrl) window.open(downloadUrl, "_blank", "noopener");
			return;
		}
		try {
			await api.post(`/api/workspaces/${encodeURIComponent(workspaceId)}/file/open-local?path=${encodeURIComponent(rel)}`);
			setStatus("已在本机打开");
			window.setTimeout(() => setStatus(null), 2000);
		} catch {
			if (downloadUrl) window.open(downloadUrl, "_blank", "noopener");
		}
	};

	return (
		<div className="md-file-card" title={path} onClick={() => onPreviewFile?.(path)}>
			<span className="md-file-card-icon">
				<Icon name="box" size={17} />
			</span>
			<span className="md-file-card-name" title={name}>{name}</span>
			<span className={`md-file-card-sub${status ? " status" : ""}`}>{status ?? (dir || `${ext} 文件`)}</span>
			{size !== null && <span className="md-file-card-size">{formatBytes(size)}</span>}
			<div className="md-file-card-actions" onClick={(e) => e.stopPropagation()}>
				{onPreviewFile && (
					<button type="button" className="md-file-btn icon" title="预览" aria-label="预览" onClick={() => onPreviewFile(path)}>
						<Icon name="eye" size={14} />
					</button>
				)}
				<button type="button" className="md-file-btn open-local" title="在本机应用中打开" onClick={() => void openLocal()}>
					<Icon name="folder-open" size={13} />
					<span>本地打开</span>
				</button>
				{downloadUrl && (
					<a className="md-file-btn icon" href={downloadUrl} download title="下载" aria-label="下载" onClick={(e) => e.stopPropagation()}>
						<Icon name="download" size={14} />
					</a>
				)}
			</div>
		</div>
	);
}

export function FileBlockCard({
	paths,
	onPreviewFile,
}: {
	paths: string[];
	onPreviewFile?: (path: string) => void;
}) {
	const [workspaceId] = useState<string | null>(() => localStorage.getItem(storageKey("workspace")));
	return (
		<div className="md-file-block">
			{paths.map((p) => (
				<FileCardRow key={p} path={p} workspaceId={workspaceId} onPreviewFile={onPreviewFile} />
			))}
		</div>
	);
}
