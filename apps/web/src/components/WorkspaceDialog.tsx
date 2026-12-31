import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
	CreateWorkspaceInput,
	LocalDirectoryListing,
	SshConnectionInfo,
	SshDirectoryListing,
	SshWorkspaceInput,
	Workspace,
} from "@app/protocol";
import { api, errorText } from "../api";
import { Modal } from "./Modal";
import { Icon } from "./Icon";
import { useI18n } from "../i18n";

export interface WorkspaceDialogProps {
	workspaces: Workspace[];
	activeId: string;
	onClose: () => void;
	onSelect: (id: string) => void;
	onChanged: () => Promise<void>;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
}

const EMPTY_SSH = {
	host: "",
	port: "22",
	username: "",
	authType: "password" as "password" | "privateKey",
	password: "",
	privateKeyPath: "",
	passphrase: "",
};

/** Windows paths are shown with forward slashes (like the original picker: D:/pi-web-ui); Node accepts them on input. */
function toDisplayPath(path: string): string {
	return path.replace(/\\/g, "/");
}

/** Folder name of a local or remote directory path (default project name for the selected folder). */
function folderName(path: string): string {
	const normalized = path.replace(/[\\/]+$/, "");
	const base = normalized.split(/[\\/]/).pop() ?? "";
	return base && base !== "." ? base : path;
}

interface PickerListing {
	path: string;
	parent: string | null;
	directories: { name: string; path: string }[];
	files?: { name: string; path: string }[];
}

/** Private-key path input: auto-drops ~/.ssh candidates on focus and offers a local file picker modal. */
function SshKeyInput({ value, onChange }: { value: string; onChange: (path: string) => void }) {
	const { t, locale } = useI18n();
	const [open, setOpen] = useState(false);
	const [candidates, setCandidates] = useState<{ name: string; path: string }[] | null>(null);
	const [sshDir, setSshDir] = useState<string>("");
	const [loadingKeys, setLoadingKeys] = useState(false);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [pickerListing, setPickerListing] = useState<LocalDirectoryListing | null>(null);
	const [pickerInputPath, setPickerInputPath] = useState("");
	const [pickerLoading, setPickerLoading] = useState(false);
	const [pickerError, setPickerError] = useState<string | null>(null);
	const wrapRef = useRef<HTMLDivElement>(null);

	const loadKeys = async () => {
		setLoadingKeys(true);
		try {
			const res = await api.get<{ directory: string; keys: { name: string; path: string }[] }>("/api/workspaces/local/ssh-keys");
			setCandidates(res.keys);
			setSshDir(res.directory);
		} catch {
			setCandidates([]);
		} finally {
			setLoadingKeys(false);
		}
	};

	useEffect(() => {
		if (!open) return;
		const onDown = (e: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		return () => document.removeEventListener("mousedown", onDown);
	}, [open]);

	const fetchFiles = async (path?: string) => {
		setPickerLoading(true);
		setPickerError(null);
		try {
			const res = await api.post<LocalDirectoryListing>("/api/workspaces/local/browse", path !== undefined ? { path } : {});
			setPickerListing(res);
			setPickerInputPath(toDisplayPath(res.path));
		} catch (err) {
			setPickerError(errorText(err));
		} finally {
			setPickerLoading(false);
		}
	};

	const openPicker = () => {
		setOpen(false);
		setPickerOpen(true);
		const normalized = value.trim().replace(/\\/g, "/");
		const initial = normalized ? (normalized.includes("/") ? normalized.slice(0, normalized.lastIndexOf("/")) || "/" : undefined) : sshDir || undefined;
		void fetchFiles(initial);
	};

	return (
		<div className="ssh-key-input-wrap" ref={wrapRef}>
			<div className="ssh-key-input-group">
				<input
					id="ssh-key"
					className="input mono project-grow"
					placeholder="C:\Users\you\.ssh\id_ed25519"
					value={value}
					spellCheck={false}
					autoComplete="off"
					onFocus={() => {
						setOpen(true);
						void loadKeys();
					}}
					onChange={(e) => {
						onChange(e.target.value);
						setOpen(true);
					}}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							e.preventDefault();
							e.stopPropagation();
							setOpen(false);
						}
					}}
				/>
				<button
					type="button"
					className="project-tool-btn ssh-key-toggle"
					aria-label={t("settings.workspace.keyList")}
					data-tip={t("settings.workspace.keyListTip")}
					data-tip-pos="down"
					onClick={() => {
						if (!open) void loadKeys();
						setOpen(!open);
					}}
				>
					<Icon name={open ? "chevron-up" : "chevron-down"} size={14} />
				</button>
				<button type="button" className="btn sm ssh-key-browse-btn" onClick={openPicker}>
					<Icon name="folder" size={13} />
					<span>{t("settings.workspace.selectFile")}</span>
				</button>
			</div>
			{open && (
				<div className="ssh-key-menu" role="listbox" aria-label={t("settings.workspace.keyList")}>
					{loadingKeys && <div className="ssh-key-menu-empty">{t("settings.workspace.readingSsh")}</div>}
					{!loadingKeys && candidates && candidates.length === 0 && (
						<div className="ssh-key-menu-empty">{t("settings.workspace.noSshKeys")}</div>
					)}
					{!loadingKeys &&
						candidates
							?.filter((item) => !value.trim() || item.name.toLowerCase().includes(value.trim().toLowerCase()) || item.path.toLowerCase().includes(value.trim().toLowerCase()))
							.map((item) => (
								<button
									type="button"
									key={item.path}
									className={`ssh-key-option${value.trim() === item.path ? " active" : ""}`}
									onClick={() => {
										onChange(item.path);
										setOpen(false);
									}}
								>
									<Icon name="file-text" size={14} />
									<span className="ssh-key-option-text">
										<span className="ssh-key-option-name">{item.name}</span>
										<span className="ssh-key-option-path mono">{toDisplayPath(item.path)}</span>
									</span>
								</button>
							))}
				</div>
			)}
			{pickerOpen && (
				<Modal
					title={t("settings.workspace.selectKeyFileTitle")}
					narrow
					className="ssh-key-picker-modal"
					onClose={() => setPickerOpen(false)}
					footer={
						<div className="modal-actions">
							<button type="button" className="btn" onClick={() => setPickerOpen(false)}>
								{t("settings.workspace.cancel")}
							</button>
						</div>
					}
				>
					<div className="project-toolbar">
						<button
							type="button"
							className="project-tool-btn"
							aria-label={t("settings.workspace.home")}
							data-tip={t("settings.workspace.home")}
							data-tip-pos="down"
							onClick={() => void fetchFiles("")}
						>
							<Icon name="home" size={14} />
						</button>
						<button
							type="button"
							className="project-tool-btn"
							aria-label={t("settings.workspace.upDir")}
							data-tip={t("settings.workspace.upDir")}
							data-tip-pos="down"
							onClick={() => pickerListing?.parent != null && void fetchFiles(pickerListing.parent)}
							disabled={pickerListing?.parent == null || pickerLoading}
						>
							<Icon name="arrow-up" size={14} />
						</button>
					</div>
					<input
						className="input mono project-path-input"
						value={pickerInputPath}
						onChange={(e) => setPickerInputPath(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								void fetchFiles(pickerInputPath.trim());
							}
						}}
						placeholder={t("settings.workspace.pathInputPlaceholder")}
						spellCheck={false}
						aria-label={t("settings.workspace.keyDirAria")}
					/>
					{pickerError && (
						<div className="project-error">
							<Icon name="x" size={12} />
							<span>{pickerError}</span>
						</div>
					)}
					<div className="project-dir-list ssh-key-file-list">
						{pickerLoading && <div className="project-dir-empty">{t("settings.workspace.readingDir")}</div>}
						{!pickerLoading && pickerListing && (
							<>
								{pickerListing.parent !== null && (
									<div className="project-dir-row parent">
										<button type="button" className="project-dir-main" onClick={() => void fetchFiles(pickerListing.parent!)}>
											<Icon name="folder" size={15} className="project-folder-icon" />
											<span className="project-dir-name">..</span>
										</button>
									</div>
								)}
								{pickerListing.directories.map((dir) => (
									<div className="project-dir-row" key={dir.path}>
										<button type="button" className="project-dir-main" onClick={() => void fetchFiles(dir.path)}>
											<Icon name="folder" size={15} className="project-folder-icon" />
											<span className="project-dir-name">{dir.name}</span>
										</button>
									</div>
								))}
								{(pickerListing.files ?? []).map((file) => (
									<div className="project-dir-row ssh-key-file-row" key={file.path}>
										<button
											type="button"
											className="project-dir-main"
											onClick={() => {
												onChange(file.path);
												setPickerOpen(false);
											}}
										>
											<Icon name="file-text" size={15} className="project-folder-icon" />
											<span className="project-dir-name mono">{file.name}</span>
										</button>
									</div>
								))}
								{pickerListing.directories.length === 0 && (pickerListing.files ?? []).length === 0 && pickerListing.path !== "" && (
									<div className="project-dir-empty">{t("settings.workspace.emptyDir")}</div>
								)}
							</>
						)}
					</div>
				</Modal>
			)}
		</div>
	);
}

interface DirPickerBodyProps {
	pathLine: string;
	inputPath: string;
	onInputPathChange: (value: string) => void;
	onInputEnter: () => void;
	name: string;
	onNameChange: (value: string) => void;
	onNameEnter: () => void;
	namePlaceholder?: string;
	listing: PickerListing | null;
	loading: boolean;
	error: string | null;
	busy: boolean;
	onHome?: () => void;
	onUp: () => void;
	onOpenCurrent: () => void;
	onOpenDir: (path: string) => void;
	onNavigate: (path: string) => void;
	toolbarExtras?: ReactNode;
	newFolderRow?: ReactNode;
}

/** Shared directory picker UI for the local tab and the remote SSH browse step (matches the original app picker). */
function DirPickerBody(props: DirPickerBodyProps) {
	const { t, locale } = useI18n();
	const {
		pathLine,
		inputPath,
		onInputPathChange,
		onInputEnter,
		name,
		onNameChange,
		onNameEnter,
		namePlaceholder,
		listing,
		loading,
		error,
		busy,
		onHome,
		onUp,
		onOpenCurrent,
		onOpenDir,
		onNavigate,
		toolbarExtras,
		newFolderRow,
	} = props;
	return (
		<div className="project-picker">
			<div className="project-current-path">
				<Icon name="folder" size={14} className="project-folder-icon" />
				<span className="mono ellipsis" data-tip={pathLine}>
					{pathLine || "…"}
				</span>
			</div>

			<div className="project-toolbar">
				{onHome && (
					<button type="button" className="project-tool-btn" data-tip={t("settings.workspace.home")} data-tip-pos="down" aria-label={t("settings.workspace.home")} onClick={onHome} disabled={loading}>
						<Icon name="home" size={14} />
					</button>
				)}
				<button
					type="button"
					className="project-tool-btn"
					data-tip={t("settings.workspace.upDir")}
					data-tip-pos="down"
					aria-label={t("settings.workspace.upDir")}
					onClick={onUp}
					disabled={listing?.parent === null || listing?.parent === undefined || loading}
				>
					<Icon name="arrow-up" size={14} />
				</button>
				{toolbarExtras}
				<span className="spacer" />
				<button
					type="button"
					className="project-confirm-btn"
					data-tip={t("settings.workspace.openCurrentTip")}
					data-tip-pos="down"
					data-tip-align="end"
					aria-label={t("settings.workspace.openCurrentAria")}
					onClick={onOpenCurrent}
					disabled={busy || loading || !inputPath.trim()}
				>
					{busy ? <Icon name="spinner" size={15} className="spin" /> : <Icon name="check" size={16} />}
				</button>
			</div>

			<input
				className="input mono project-path-input"
				value={inputPath}
				onChange={(e) => onInputPathChange(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter") {
						e.preventDefault();
						onInputEnter();
					}
				}}
				placeholder={t("settings.workspace.pathInputPlaceholder")}
				spellCheck={false}
				aria-label={t("settings.workspace.dirPathAria")}
			/>

			<div className="project-name-row">
				<Icon name="tag" size={14} />
				<input
					className="input project-name-input"
					value={name}
					onChange={(e) => onNameChange(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							onNameEnter();
						}
					}}
					placeholder={namePlaceholder ?? t("settings.workspace.namePlaceholderDefault")}
					spellCheck={false}
					aria-label={t("settings.workspace.nameAriaDefault")}
				/>
			</div>

			{error && (
				<div className="project-error">
					<Icon name="x" size={12} />
					<span>{error}</span>
				</div>
			)}

			{newFolderRow}

			<div className="project-dir-list">
				{loading && <div className="project-dir-empty">{t("settings.workspace.readingDir")}</div>}
				{!loading && !listing && !error && <div className="project-dir-empty">{t("settings.workspace.noDirContent")}</div>}
				{!loading && listing && (
					<>
						{listing.parent !== null && (
							<div className="project-dir-row parent">
								<button type="button" className="project-dir-main" onClick={() => onNavigate(listing.parent!)}>
									<Icon name="folder" size={15} className="project-folder-icon" />
									<span className="project-dir-name">..</span>
								</button>
							</div>
						)}
						{listing.directories.length === 0 && (
							<div className="project-dir-empty">{listing.path === "" ? t("settings.workspace.noDrives") : t("settings.workspace.noSubfolders")}</div>
						)}
						{listing.directories.map((dir) => (
							<div className="project-dir-row" key={dir.path}>
								<button
									type="button"
									className="project-dir-main"
									data-tip={toDisplayPath(dir.path)}
									data-tip-pos="down"
									onClick={() => onNavigate(dir.path)}
								>
									<Icon name="folder" size={15} className="project-folder-icon" />
									<span className="project-dir-name">{dir.name}</span>
								</button>
								<button
									type="button"
									className="project-row-check"
									data-tip={t("settings.workspace.openFolderTip")}
									data-tip-align="end"
									aria-label={t("settings.workspace.openNamedAria", { name: dir.name })}
									onClick={() => onOpenDir(dir.path)}
									disabled={busy}
								>
									<Icon name="check" size={14} />
								</button>
							</div>
						))}
					</>
				)}
			</div>
		</div>
	);
}

/**
 * "打开项目" dialog modeled on the original app project picker:
 * top tabs 本地目录 / 远程 (SSH) with the close icon pinned to the top-right corner.
 * Local tab = folder picker (home / up / saved folders & drives / new folder + green confirm button).
 * SSH tab = saved remote connections, credentials form, then a remote folder picker after "连接并探测环境".
 */
export function WorkspaceDialog({ workspaces, activeId, onClose, onSelect, onChanged, notify }: WorkspaceDialogProps) {
	const { t, locale } = useI18n();
	const [tab, setTab] = useState<"local" | "ssh">("local");

	// ---------- local picker ----------
	const [localPath, setLocalPath] = useState("");
	const [localName, setLocalName] = useState("");
	const [localListing, setLocalListing] = useState<LocalDirectoryListing | null>(null);
	const [localLoading, setLocalLoading] = useState(false);
	const [localError, setLocalError] = useState<string | null>(null);
	const [bookmarksOpen, setBookmarksOpen] = useState(false);
	const [newFolderOpen, setNewFolderOpen] = useState(false);
	const [newFolderName, setNewFolderName] = useState("");
	const newFolderInputRef = useRef<HTMLInputElement>(null);

	// ---------- ssh form / remote picker ----------
	const [ssh, setSsh] = useState(EMPTY_SSH);
	const [remember, setRemember] = useState(true);
	/** 配置名称: display name of the saved connection (not the project name). */
	const [sshName, setSshName] = useState("");
	/** Id of the saved connection backing the current form (reuses stored credentials while fields stay untouched). */
	const [connectionId, setConnectionId] = useState<string | null>(null);
	const [connections, setConnections] = useState<SshConnectionInfo[]>([]);
	const [connectingConnId, setConnectingConnId] = useState<string | null>(null);
	const [sshError, setSshError] = useState<string | null>(null);
	const [sshBusy, setSshBusy] = useState<"probe" | "open" | null>(null);
	const [sshPhase, setSshPhase] = useState<"form" | "browse">("form");
	const [sshListing, setSshListing] = useState<SshDirectoryListing | null>(null);
	const [sshHomePath, setSshHomePath] = useState("");
	const [sshPathInput, setSshPathInput] = useState("");
	const [sshBrowsing, setSshBrowsing] = useState(false);
	/** Project name in the remote folder picker; defaults to the selected folder's name until edited. */
	const [sshProjectName, setSshProjectName] = useState("");
	const [sshProjectNameEdited, setSshProjectNameEdited] = useState(false);

	const [busy, setBusy] = useState<string | null>(null);

	const localWorkspaces = workspaces.filter((w) => w.kind === "local");

	// ---------- local actions ----------
	const fetchLocalDirs = async (path?: string): Promise<boolean> => {
		setLocalLoading(true);
		setLocalError(null);
		try {
			const res = await api.post<LocalDirectoryListing>("/api/workspaces/local/browse", path !== undefined ? { path } : {});
			setLocalListing(res);
			setLocalPath(toDisplayPath(res.path));
			setBookmarksOpen(false);
			return true;
		} catch (err) {
			setLocalError(errorText(err));
			return false;
		} finally {
			setLocalLoading(false);
		}
	};

	const loadConnections = async (): Promise<void> => {
		try {
			setConnections(await api.get<SshConnectionInfo[]>("/api/workspaces/ssh/connections"));
		} catch (err) {
			setSshError(errorText(err));
		}
	};

	useEffect(() => {
		const active = workspaces.find((w) => w.id === activeId && w.kind === "local");
		const start = active?.path ?? workspaces.find((w) => w.kind === "local")?.path;
		void fetchLocalDirs(start);
		void loadConnections();
		// Load the starting directory and saved connections once when the dialog opens.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const openLocal = async (pathOverride?: string) => {
		const target = (pathOverride ?? localPath).trim();
		if (!target) {
			setLocalError(t("settings.workspace.errLocalPathRequired"));
			return;
		}
		setBusy("local");
		setLocalError(null);
		try {
			const body: CreateWorkspaceInput = {
				kind: "local",
				path: target,
				...(localName.trim() ? { name: localName.trim() } : {}),
			};
			const ws = await api.post<Workspace>("/api/workspaces", body);
			await onChanged();
			onSelect(ws.id);
			notify(t("settings.workspace.openedWorkspace", { name: ws.name }), "ok");
			onClose();
		} catch (err) {
			setLocalError(errorText(err));
		} finally {
			setBusy(null);
		}
	};

	const createFolder = async () => {
		const name = newFolderName.trim();
		if (!name || !localListing) return;
		setBusy("mkdir");
		setLocalError(null);
		try {
			const res = await api.post<LocalDirectoryListing>("/api/workspaces/local/mkdir", { path: localListing.path, name });
			setLocalListing(res);
			setNewFolderName("");
			setNewFolderOpen(false);
		} catch (err) {
			setLocalError(errorText(err));
		} finally {
			setBusy(null);
		}
	};

	// ---------- ssh actions ----------
	/** Editing any credential field detaches the form from the saved connection so the new values are used. */
	const updateSsh = (patch: Partial<typeof EMPTY_SSH>) => {
		setConnectionId(null);
		setSsh((prev) => ({ ...prev, ...patch }));
	};

	const sshAuthFields = (): Pick<SshWorkspaceInput, "host" | "port" | "username" | "authType" | "password" | "privateKeyPath" | "passphrase"> => ({
		host: ssh.host.trim(),
		port: Number(ssh.port) || 22,
		username: ssh.username.trim(),
		authType: ssh.authType,
		...(ssh.authType === "password"
			? { password: ssh.password }
			: { privateKeyPath: ssh.privateKeyPath.trim(), ...(ssh.passphrase ? { passphrase: ssh.passphrase } : {}) }),
	});

	/** Saved-connection sessions reuse the stored secret server-side (no password re-entry until a field is edited). */
	const sshCredentialBody = (): Pick<
		SshWorkspaceInput,
		"connectionId" | "host" | "port" | "username" | "authType" | "password" | "privateKeyPath" | "passphrase"
	> => {
		if (connectionId && !ssh.password && !ssh.passphrase) return { connectionId };
		return sshAuthFields();
	};

	const validateSshForm = (): string | null => {
		if (connectionId) return null;
		if (!ssh.host.trim()) return t("settings.workspace.errHostRequired");
		if (!ssh.username.trim()) return t("settings.workspace.errUsernameRequired");
		if (ssh.authType === "password" && !ssh.password) return t("settings.workspace.errPasswordRequired");
		if (ssh.authType === "privateKey" && !ssh.privateKeyPath.trim()) return t("settings.workspace.errKeyPathRequired");
		return null;
	};

	const resetRemotePicker = (res: SshDirectoryListing): void => {
		setSshListing(res);
		setSshHomePath(res.path);
		setSshPathInput(toDisplayPath(res.path));
		setSshProjectName("");
		setSshProjectNameEdited(false);
		setSshPhase("browse");
	};

	/** "记住此连接": save the connection config WITHOUT any directory (best-effort; never blocks opening the project). */
	const saveConnectionIfRemembered = async (): Promise<void> => {
		if (!remember) return;
		try {
			const fields = sshAuthFields();
			const saved = await api.post<SshConnectionInfo>("/api/workspaces/ssh/connections", {
				...(connectionId ? { id: connectionId } : {}),
				...(sshName.trim() ? { name: sshName.trim() } : {}),
				host: fields.host,
				port: fields.port,
				username: fields.username,
				authType: fields.authType,
				...(fields.authType === "password"
					? fields.password
						? { password: fields.password }
						: {}
					: { ...(fields.privateKeyPath ? { privateKeyPath: fields.privateKeyPath } : {}), ...(fields.passphrase ? { passphrase: fields.passphrase } : {}) }),
			});
			setConnectionId(saved.id);
			await loadConnections();
		} catch (err) {
			console.warn("[app] failed to remember SSH connection:", errorText(err));
		}
	};

	const probeSsh = async () => {
		const problem = validateSshForm();
		if (problem) {
			setSshError(problem);
			return;
		}
		setSshBusy("probe");
		setSshError(null);
		try {
			const res = await api.post<SshDirectoryListing>("/api/workspaces/ssh/browse", sshCredentialBody());
			await saveConnectionIfRemembered();
			resetRemotePicker(res);
		} catch (err) {
			setSshError(errorText(err));
		} finally {
			setSshBusy(null);
		}
	};

	/** Clicking a saved connection (directory-less config) probes it and opens the remote folder picker. */
	const openSavedConnection = async (conn: SshConnectionInfo) => {
		setSshError(null);
		setSsh({
			host: conn.host,
			port: String(conn.port),
			username: conn.username,
			authType: conn.authType,
			password: "",
			privateKeyPath: conn.privateKeyPath ?? "",
			passphrase: "",
		});
		setSshName(conn.name || `${conn.username}@${conn.host}`);
		setConnectionId(conn.id);
		setRemember(true);
		setConnectingConnId(conn.id);
		setSshBusy("probe");
		try {
			const res = await api.post<SshDirectoryListing>("/api/workspaces/ssh/browse", { connectionId: conn.id });
			resetRemotePicker(res);
		} catch (err) {
			setSshError(errorText(err));
		} finally {
			setSshBusy(null);
			setConnectingConnId(null);
		}
	};

	const fetchSshDirs = async (path?: string): Promise<boolean> => {
		const problem = validateSshForm();
		if (problem) {
			setSshError(problem);
			return false;
		}
		setSshBrowsing(true);
		setSshError(null);
		try {
			const res = await api.post<SshDirectoryListing>("/api/workspaces/ssh/browse", {
				...sshCredentialBody(),
				...(path ? { remotePath: path } : {}),
			});
			setSshListing(res);
			setSshPathInput(toDisplayPath(res.path));
			return true;
		} catch (err) {
			setSshError(errorText(err));
			return false;
		} finally {
			setSshBrowsing(false);
		}
	};

	const openSsh = async (pathOverride?: string) => {
		const problem = validateSshForm();
		if (problem) {
			setSshError(problem);
			return;
		}
		const remotePath = (pathOverride ?? sshPathInput).trim();
		if (!remotePath) {
			setSshError(t("settings.workspace.errRemotePathRequired"));
			return;
		}
		setSshBusy("open");
		setSshError(null);
		try {
			// Project name defaults to the selected folder's name unless the user typed their own.
			const projectName = sshProjectNameEdited && sshProjectName.trim() ? sshProjectName.trim() : folderName(remotePath);
			const payload: SshWorkspaceInput = {
				...sshCredentialBody(),
				remotePath,
				remember,
				...(sshName.trim() ? { connectionName: sshName.trim() } : {}),
			};
			const body: CreateWorkspaceInput = { kind: "ssh", name: projectName, ssh: payload };
			const ws = await api.post<Workspace>("/api/workspaces", body);
			await onChanged();
			onSelect(ws.id);
			notify(t("settings.workspace.openedSshWorkspace", { name: ws.name }), "ok");
			onClose();
		} catch (err) {
			setSshError(errorText(err));
		} finally {
			setSshBusy(null);
		}
	};

	const removeSavedConnection = async (conn: SshConnectionInfo) => {
		if (!window.confirm(t("settings.workspace.confirmRemoveConnection", { name: conn.name }))) return;
		setBusy(`rm-${conn.id}`);
		setSshError(null);
		try {
			await api.del(`/api/workspaces/ssh/connections/${encodeURIComponent(conn.id)}`);
			await loadConnections();
			if (connectionId === conn.id) setConnectionId(null);
			notify(t("settings.workspace.removedConnection", { name: conn.name }), "info");
		} catch (err) {
			setSshError(errorText(err));
		} finally {
			setBusy(null);
		}
	};

	return (
		<Modal
			className="project-modal"
			flushBody
			title={
				<div className="project-tabs" role="tablist">
					<button
						type="button"
						role="tab"
						aria-selected={tab === "local"}
						className={`project-tab${tab === "local" ? " active" : ""}`}
						onClick={() => setTab("local")}
					>
						<Icon name="monitor" size={14} /> {t("settings.workspace.tabLocal")}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={tab === "ssh"}
						className={`project-tab${tab === "ssh" ? " active" : ""}`}
						onClick={() => setTab("ssh")}
					>
						<Icon name="globe" size={14} /> {t("settings.workspace.tabSsh")}
					</button>
				</div>
			}
			onClose={onClose}
		>
			<div className="project-dialog-body">
				{tab === "local" && (
					<DirPickerBody
						pathLine={localListing ? (localListing.path ? toDisplayPath(localListing.path) : t("settings.workspace.thisComputer")) : toDisplayPath(localPath)}
						inputPath={localPath}
						onInputPathChange={setLocalPath}
						onInputEnter={() => void fetchLocalDirs(localPath.trim() || undefined)}
						name={localName}
						onNameChange={setLocalName}
						onNameEnter={() => void openLocal()}
						listing={localListing}
						loading={localLoading}
						error={localError}
						busy={busy === "local"}
						onHome={() => void fetchLocalDirs(undefined)}
						onUp={() => localListing?.parent != null && void fetchLocalDirs(localListing.parent)}
						onOpenCurrent={() => void openLocal()}
						onOpenDir={(path) => void openLocal(path)}
						onNavigate={(path) => void fetchLocalDirs(path)}
						toolbarExtras={
							<>
								<div className="project-bookmarks-wrap">
									<button
										type="button"
										className={`project-tool-btn${bookmarksOpen ? " active" : ""}`}
										data-tip={t("settings.workspace.savedDirsTip")}
										data-tip-pos="down"
										aria-label={t("settings.workspace.savedDirsTip")}
										onClick={() => setBookmarksOpen((v) => !v)}
									>
										<Icon name="bookmark" size={14} />
									</button>
									{bookmarksOpen && (
										<>
											<div className="project-popover-backdrop" onClick={() => setBookmarksOpen(false)} />
											<div className="project-popover">
												<div className="project-popover-label">{t("settings.workspace.savedLocalDirs")}</div>
												{localWorkspaces.length === 0 && <div className="project-popover-empty">{t("settings.workspace.noSavedLocalDirs")}</div>}
												{localWorkspaces.map((ws) => (
													<button
														key={ws.id}
														type="button"
														className="project-popover-item"
														onClick={() => {
															setBookmarksOpen(false);
															void fetchLocalDirs(ws.path);
														}}
													>
														<Icon name="folder" size={13} />
														<span className="ellipsis mono">{toDisplayPath(ws.path)}</span>
													</button>
												))}
												{localListing?.roots && localListing.roots.length > 1 && (
													<>
														<div className="project-popover-label">{t("settings.workspace.drives")}</div>
														<div className="project-popover-drives">
															{localListing.roots.map((root) => (
																<button
																	key={root.path}
																	type="button"
																	className="project-drive-chip"
																	onClick={() => {
																		setBookmarksOpen(false);
																		void fetchLocalDirs(root.path);
																	}}
																>
																	{root.name}
																</button>
															))}
														</div>
													</>
												)}
											</div>
										</>
									)}
								</div>
								<button
									type="button"
									className={`project-tool-btn${newFolderOpen ? " active" : ""}`}
									data-tip={t("settings.workspace.newFolder")}
									data-tip-pos="down"
									aria-label={t("settings.workspace.newFolder")}
									disabled={!localListing || localListing.path === ""}
									onClick={() => {
										setNewFolderOpen((v) => !v);
										setNewFolderName("");
										setTimeout(() => newFolderInputRef.current?.focus(), 0);
									}}
								>
									<Icon name="folder-plus" size={14} />
								</button>
							</>
						}
						newFolderRow={
							newFolderOpen ? (
								<div className="project-newfolder">
									<Icon name="folder-plus" size={13} />
									<input
										ref={newFolderInputRef}
										className="input mono project-newfolder-input"
										placeholder={t("settings.workspace.newFolderPlaceholder")}
										value={newFolderName}
										onChange={(e) => setNewFolderName(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter") {
												e.preventDefault();
												void createFolder();
											} else if (e.key === "Escape") {
												e.preventDefault();
												e.stopPropagation();
												setNewFolderOpen(false);
											}
										}}
									/>
									<button type="button" className="btn sm primary" disabled={busy === "mkdir" || !newFolderName.trim()} onClick={() => void createFolder()}>
										{busy === "mkdir" ? t("settings.workspace.creating") : t("settings.workspace.create")}
									</button>
									<button type="button" className="btn sm" onClick={() => setNewFolderOpen(false)}>
										{t("settings.workspace.cancel")}
									</button>
								</div>
							) : null
						}
					/>
				)}

				{tab === "ssh" && sshPhase === "form" && (
					<div className="project-ssh-form">
						<div className="project-section-label">
							<Icon name="server" size={13} /> {t("settings.workspace.savedRemotes")}
						</div>
						{connections.length === 0 && <div className="project-saved-empty">{t("settings.workspace.noSavedRemotes")}</div>}
						{connections.length > 0 && (
							<div className="project-saved-list">
								{connections.map((conn) => {
									const connecting = connectingConnId === conn.id;
									const label = conn.name || `${conn.username}@${conn.host}`;
									return (
										<div
											key={conn.id}
											className={`project-saved-card${connecting ? " busy" : ""}`}
											role="button"
											tabIndex={0}
											data-tip={t("settings.workspace.savedConnTip")}
											data-tip-pos="down"
											onClick={() => {
												if (!sshBusy) void openSavedConnection(conn);
											}}
											onKeyDown={(e) => {
												if ((e.key === "Enter" || e.key === " ") && !sshBusy) {
													e.preventDefault();
													void openSavedConnection(conn);
												}
											}}
										>
											<span className="project-saved-icon">
												{connecting ? <Icon name="spinner" size={15} className="spin" /> : <Icon name="server" size={15} />}
											</span>
											<div className="project-saved-main">
												<div className="project-saved-title">{label}</div>
												<div className="project-saved-sub mono">
													{conn.username}@{conn.host}:{conn.port}
													{connecting ? t("settings.workspace.connectingAndReading") : ""}
												</div>
											</div>
											<button
												type="button"
												className="icon-btn sm project-saved-del"
												data-tip={t("settings.workspace.removeSavedTip")}
												data-tip-align="end"
												aria-label={t("settings.workspace.removeSavedAria")}
												disabled={busy === `rm-${conn.id}`}
												onClick={(e) => {
													e.stopPropagation();
													void removeSavedConnection(conn);
												}}
											>
												<Icon name="trash" size={14} />
											</button>
										</div>
									);
								})}
							</div>
						)}

						{sshError && (
							<div className="project-error">
								<Icon name="x" size={12} />
								<span>{sshError}</span>
							</div>
						)}

						{connectionId && (
							<div className="project-conn-hint">
								<Icon name="link" size={12} />
								<span>
									{t("settings.workspace.usingSavedConn", { name: connections.find((c) => c.id === connectionId)?.name || sshName || connectionId })}
								</span>
							</div>
						)}

						<div className="project-form-row">
							<label className="project-label" htmlFor="ssh-host">
								{t("settings.workspace.hostLabel")}
							</label>
							<input
								id="ssh-host"
								className="input mono project-grow"
								placeholder="192.168.1.100"
								value={ssh.host}
								spellCheck={false}
								onChange={(e) => updateSsh({ host: e.target.value })}
							/>
							<label className="project-label project-label-inline" htmlFor="ssh-port">
								{t("settings.workspace.portLabel")}
							</label>
							<input
								id="ssh-port"
								className="input mono project-port"
								placeholder="22"
								value={ssh.port}
								inputMode="numeric"
								onChange={(e) => updateSsh({ port: e.target.value.replace(/[^0-9]/g, "") })}
							/>
						</div>

						<div className="project-form-row">
							<label className="project-label" htmlFor="ssh-user">
								{t("settings.workspace.usernameLabel")}
							</label>
							<input
								id="ssh-user"
								className="input mono project-grow"
								placeholder="root / ubuntu"
								value={ssh.username}
								spellCheck={false}
								onChange={(e) => updateSsh({ username: e.target.value })}
							/>
						</div>

						<div className="project-form-row">
							<label className="project-label" htmlFor="ssh-auth">
								{t("settings.workspace.authTypeLabel")}
							</label>
							<select
								id="ssh-auth"
								className="input project-select"
								value={ssh.authType}
								onChange={(e) => updateSsh({ authType: e.target.value as "password" | "privateKey" })}
							>
								<option value="password">{t("settings.workspace.authPassword")}</option>
								<option value="privateKey">{t("settings.workspace.authPrivateKey")}</option>
							</select>
						</div>

						{ssh.authType === "password" ? (
							<div className="project-form-row">
								<label className="project-label" htmlFor="ssh-pass">
									{t("settings.workspace.passwordLabel")}
								</label>
								<input
									id="ssh-pass"
									className="input project-grow"
									type="password"
									placeholder="••••••••"
									autoComplete="off"
									value={ssh.password}
									onChange={(e) => updateSsh({ password: e.target.value })}
								/>
							</div>
						) : (
							<>
								<div className="project-form-row">
									<label className="project-label" htmlFor="ssh-key">
										{t("settings.workspace.privateKeyLabel")}
									</label>
									<SshKeyInput value={ssh.privateKeyPath} onChange={(privateKeyPath) => updateSsh({ privateKeyPath })} />
								</div>
								<div className="project-form-row">
									<label className="project-label" htmlFor="ssh-keypass">
										{t("settings.workspace.passphraseLabel")}
									</label>
									<input
										id="ssh-keypass"
										className="input project-grow"
										type="password"
										placeholder={t("settings.workspace.optional")}
										autoComplete="off"
										value={ssh.passphrase}
										onChange={(e) => updateSsh({ passphrase: e.target.value })}
									/>
								</div>
							</>
						)}

						<label
							className="project-remember"
							data-tip={t("settings.workspace.rememberTip")}
							data-tip-pos="down"
						>
							<input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
							<span>{t("settings.workspace.rememberLabel")}</span>
						</label>

						<div className="project-form-row">
							<label className="project-label project-label-stack" htmlFor="ssh-name">
								<span>{t("settings.workspace.configName")}</span>
								<span className="project-label-sub">{t("settings.workspace.optionalParens")}</span>
							</label>
							<input
								id="ssh-name"
								className="input project-grow"
								placeholder="my-server"
								value={sshName}
								spellCheck={false}
								onChange={(e) => setSshName(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										void probeSsh();
									}
								}}
							/>
						</div>

						<button type="button" className="project-primary-btn" disabled={sshBusy === "probe"} onClick={() => void probeSsh()}>
							{sshBusy === "probe" ? t("settings.workspace.probing") : t("settings.workspace.probeButton")}
						</button>
					</div>
				)}

				{tab === "ssh" && sshPhase === "browse" && (
					<div className="project-ssh-browse">
						<div className="project-ssh-summary">
							<Icon name="server" size={14} />
							<span className="mono ellipsis">
								{ssh.username}@{ssh.host}:{Number(ssh.port) || 22}
							</span>
							<button
								type="button"
								className="project-link-btn"
								onClick={() => {
									setSshPhase("form");
									setSshError(null);
								}}
							>
								<Icon name="chevron-left" size={12} /> {t("settings.workspace.editConnection")}
							</button>
						</div>
						<DirPickerBody
							pathLine={toDisplayPath(sshListing?.path ?? sshPathInput)}
							inputPath={sshPathInput}
							onInputPathChange={setSshPathInput}
							onInputEnter={() => void fetchSshDirs(sshPathInput.trim() || undefined)}
							name={sshProjectNameEdited ? sshProjectName : sshListing ? folderName(sshListing.path) : folderName(sshPathInput)}
							onNameChange={(value) => {
								setSshProjectName(value);
								setSshProjectNameEdited(true);
							}}
							onNameEnter={() => void openSsh()}
							namePlaceholder={t("settings.workspace.sshNamePlaceholder")}
							listing={sshListing}
							loading={sshBrowsing}
							error={sshError}
							busy={sshBusy === "open"}
							onHome={() => void fetchSshDirs(sshHomePath || undefined)}
							onUp={() => sshListing?.parent && void fetchSshDirs(sshListing.parent)}
							onOpenCurrent={() => void openSsh()}
							onOpenDir={(path) => void openSsh(path)}
							onNavigate={(path) => void fetchSshDirs(path)}
						/>
					</div>
				)}
			</div>
		</Modal>
	);
}
