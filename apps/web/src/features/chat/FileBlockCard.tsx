import { useEffect, useState } from "react";
import { api } from "../../api";
import { Icon } from "../../components/Icon";
import { basenamePosix, formatBytes } from "../../format";
import { ImageLightbox } from "../attachments/ImageLightbox";
import { localFilePathFromHref } from "./file-links";
import { currentWorkspaceId, mediaKindOfPath, workspaceMediaUrl, type MediaKind } from "./media";
import { t, useI18n } from "../../i18n";

function cleanRelPath(path: string): string {
	return (localFilePathFromHref(path) ?? path)
		.replace(/\\/g, "/")
		.replace(/^(\.\.\/|\.\/)+/, "");
}

const MEDIA_ICON: Record<MediaKind, string> = { image: "image", video: "play", audio: "volume" };

function FileCardRow({

	path,
	workspaceId,
	onPreviewFile,
}: {
	path: string;
	workspaceId: string | null;
	onPreviewFile?: (path: string) => void;
}) {
	const { t } = useI18n();
	const mediaLabels: Record<MediaKind, string> = { image: t("chat.file.image"), video: t("chat.file.video"), audio: t("chat.file.audio") };
	const rel = cleanRelPath(path);
	const name = basenamePosix(rel) || path;
	const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
	const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toUpperCase() : "FILE";
	const downloadUrl = workspaceId
		? `/api/workspaces/${encodeURIComponent(workspaceId)}/file/download?path=${encodeURIComponent(rel)}`
		: undefined;
	const [size, setSize] = useState<number | null>(null);
	const [status, setStatus] = useState<string | null>(null);
	const [mediaFailed, setMediaFailed] = useState(false);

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
			setStatus(t("chat.file.openedLocally"));
			window.setTimeout(() => setStatus(null), 2000);
		} catch {
			if (downloadUrl) window.open(downloadUrl, "_blank", "noopener");
		}
	};

	// Media (image / video / audio) renders inline: seeing it must not require opening a preview first.
	// A load failure (missing file, codec the browser cannot decode) falls back to the plain file card.
	const mediaKind = mediaFailed ? null : mediaKindOfPath(rel);
	if (mediaKind && workspaceId) {
		const src = workspaceMediaUrl(workspaceId, rel);
		return (
			<div className={`md-media-card md-media-${mediaKind}`} title={path}>
				<div className="md-media-head">
					<span className="md-media-icon">
						<Icon name={MEDIA_ICON[mediaKind]} size={13} />
					</span>
					<span className="md-media-name" title={name}>
						{name}
					</span>
					<span className="md-media-sub">{status ?? (dir || mediaLabels[mediaKind])}</span>
					<span className="md-media-size">{size !== null ? formatBytes(size) : ""}</span>
					<div className="md-media-actions">
						{mediaKind === "image" && onPreviewFile && (
							<button
								type="button"
								className="md-file-btn icon"
								title={t("chat.file.previewInPanel")}
								aria-label={t("chat.file.previewInPanel")}
								onClick={() => onPreviewFile(path)}
							>
								<Icon name="eye" size={14} />
							</button>
						)}
						{downloadUrl && (
							<a className="md-file-btn icon" href={downloadUrl} download title={t("chat.file.download")} aria-label={t("chat.file.download")}>
								<Icon name="download" size={14} />
							</a>
						)}
					</div>
				</div>
				<div className="md-media-body">
					{mediaKind === "image" && (
						<ImageLightbox src={src} alt={name} className="md-media-image" />
					)}
					{mediaKind === "video" && (
						<video
							className="md-media-video"
							src={src}
							controls
							playsInline
							preload="metadata"
							onError={() => setMediaFailed(true)}
						/>
					)}
					{mediaKind === "audio" && (
						<audio
							className="md-media-audio"
							src={src}
							controls
							preload="metadata"
							onError={() => setMediaFailed(true)}
						/>
					)}
				</div>
			</div>
		);
	}

	return (
		<div className="md-file-card" title={path} onClick={() => onPreviewFile?.(path)}>
			<span className="md-file-card-icon">
				<Icon name="box" size={17} />
			</span>
			<span className="md-file-card-name" title={name}>{name}</span>
			<span className={`md-file-card-sub${status ? " status" : ""}`}>{status ?? (dir || t("chat.file.extFile", { ext }))}</span>
			<span className="md-file-card-size">{size !== null ? formatBytes(size) : ""}</span>
			<div className="md-file-card-actions" onClick={(e) => e.stopPropagation()}>
				{onPreviewFile && (
					<button type="button" className="md-file-btn icon" title={t("chat.file.preview")} aria-label={t("chat.file.preview")} onClick={() => onPreviewFile(path)}>
						<Icon name="eye" size={14} />
					</button>
				)}
				<button type="button" className="md-file-btn open-local" title={t("chat.file.openLocalApp")} onClick={() => void openLocal()}>
					<Icon name="folder-open" size={13} />
					<span>{t("chat.file.openLocally")}</span>
				</button>
				{downloadUrl && (
					<a className="md-file-btn icon" href={downloadUrl} download title={t("chat.file.download")} aria-label={t("chat.file.download")} onClick={(e) => e.stopPropagation()}>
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
	const [workspaceId] = useState<string | null>(() => currentWorkspaceId());
	return (
		<div className="md-file-block">
			{paths.map((p) => (
				<FileCardRow key={p} path={p} workspaceId={workspaceId} onPreviewFile={onPreviewFile} />
			))}
		</div>
	);
}
