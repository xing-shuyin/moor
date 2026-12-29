import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import type {
	CreateWorkspaceInput,
	LocalBrowseInput,
	LocalDirectoryListing,
	LocalMkdirInput,
	SaveSshConnectionInput,
	SshBrowseInput,
	SshConfigInput,
	SshConnectionInfo,
	SshDirectoryListing,
	SshWorkspaceInput,
	Workspace,
} from "@app/protocol";
import { LocalExecutionBackend, type ExecutionBackend } from "@app/engine";
import type { AppDatabase } from "../../infra/db/database.js";
import { newId } from "../../infra/ids.js";
import { badRequest, describeError, HttpError, notFound } from "../../infra/errors.js";
import { LocalProjectFs, resolveLocalShell } from "./local-fs.js";
import { normalizeRemoteRoot, createLocalPathGuard, resolveLocalInside, resolveRemoteInside } from "./paths.js";
import { KnownHosts, SshConnection } from "./ssh-client.js";
import { SshExecutionBackend, SshProjectFs } from "./ssh-fs.js";
import type { ProjectFs, SshConnectionConfig, SshConnectionRecord, WorkspaceRecord, WorkspaceSecrets } from "./types.js";
import { toPublicConnection, toPublicWorkspace } from "./types.js";

export interface WorkspaceServiceOptions {
	readonly dataDir: string;
	readonly db: AppDatabase;
	readonly defaultWorkspace: string;
}

export interface ConnectionTestResult {
	ok: boolean;
	message: string;
}

export class WorkspaceService {
	private readonly db: AppDatabase;
	private readonly workspaces: {
		read(): Promise<WorkspaceRecord[]>;
		write(list: WorkspaceRecord[]): Promise<void>;
		update(fn: (list: WorkspaceRecord[]) => WorkspaceRecord[]): Promise<WorkspaceRecord[]>;
	};
	private readonly connections: {
		read(): Promise<SshConnectionRecord[]>;
		write(list: SshConnectionRecord[]): Promise<void>;
		update(fn: (list: SshConnectionRecord[]) => SshConnectionRecord[]): Promise<SshConnectionRecord[]>;
	};
	private readonly secrets: {
		read(): Promise<WorkspaceSecrets>;
		write(map: WorkspaceSecrets): Promise<void>;
		update(fn: (map: WorkspaceSecrets) => WorkspaceSecrets): Promise<WorkspaceSecrets>;
	};
	private readonly knownHosts: KnownHosts;
	private readonly sshConnections = new Map<string, SshConnection>();

	constructor(private readonly options: WorkspaceServiceOptions) {
		this.db = options.db;
		this.workspaces = this.sqlCollection<WorkspaceRecord[]>(
			() => this.readWorkspaceRecords(),
			(list) => this.writeWorkspaceRecords(list),
			() => [],
		);
		this.connections = this.sqlCollection<SshConnectionRecord[]>(
			() => this.readConnectionRecords(),
			(list) => this.writeConnectionRecords(list),
			() => [],
		);
		this.secrets = this.sqlCollection<WorkspaceSecrets>(
			() => this.readSecretMap(),
			(map) => this.writeSecretMap(map),
			() => ({}),
		);
		this.knownHosts = new KnownHosts(join(options.dataDir, "known_hosts.json"));
	}

	private sqlCollection<T>(read: () => T, write: (value: T) => void, empty: () => T) {
		return {
			read: async (): Promise<T> => read(),
			write: async (value: T): Promise<void> => {
				this.db.transaction(() => write(value));
			},
			update: async (fn: (value: T) => T): Promise<T> => {
				let next = empty();
				this.db.transaction(() => {
					const current = read();
					const result = fn(current ?? empty());
					write(result);
					next = result;
				});
				return next;
			},
		};
	}

	private readWorkspaceRecords(): WorkspaceRecord[] {
		const rows = this.db.prepare("SELECT * FROM workspaces ORDER BY created_at ASC, rowid ASC").all() as Array<Record<string, unknown>>;
		return rows.map((row) => {
			let ssh: WorkspaceRecord["ssh"];
			if (typeof row.ssh_json === "string" && row.ssh_json) {
				try {
					ssh = JSON.parse(row.ssh_json) as WorkspaceRecord["ssh"];
				} catch {}
			}
			return {
				id: String(row.id),
				name: String(row.name ?? ""),
				kind: String(row.kind ?? "local") as WorkspaceRecord["kind"],
				path: String(row.path ?? ""),
				createdAt: Number(row.created_at ?? 0),
				...(row.archived_at !== null && row.archived_at !== undefined ? { archivedAt: Number(row.archived_at) } : {}),
				...(ssh ? { ssh } : {}),
			};
		});
	}

	private writeWorkspaceRecords(list: WorkspaceRecord[]): void {
		this.db.prepare("DELETE FROM workspaces").run();
		const insert = this.db.prepare(
			"INSERT INTO workspaces(id, name, path, kind, archived_at, ssh_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		for (const record of list) {
			insert.run(
				record.id,
				record.name,
				record.path,
				record.kind,
				record.archivedAt ?? null,
				record.ssh ? JSON.stringify(record.ssh) : null,
				record.createdAt,
				Date.now(),
			);
		}
	}

	private readConnectionRecords(): SshConnectionRecord[] {
		const rows = this.db.prepare("SELECT * FROM ssh_connections ORDER BY created_at ASC, rowid ASC").all() as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: String(row.id),
			name: String(row.name ?? ""),
			host: String(row.host ?? ""),
			port: Number(row.port ?? 22),
			username: String(row.username ?? ""),
			authType: String(row.auth_type ?? "password") as SshConnectionRecord["authType"],
			...(typeof row.private_key_path === "string" && row.private_key_path ? { privateKeyPath: row.private_key_path } : {}),
			createdAt: Number(row.created_at ?? 0),
			updatedAt: Number(row.updated_at ?? 0),
		}));
	}

	private writeConnectionRecords(list: SshConnectionRecord[]): void {
		this.db.prepare("DELETE FROM ssh_connections").run();
		const insert = this.db.prepare(
			`INSERT INTO ssh_connections(id, name, host, port, username, auth_type, private_key_path, has_secret, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
		);
		for (const record of list) {
			insert.run(
				record.id,
				record.name,
				record.host,
				record.port,
				record.username,
				record.authType,
				record.privateKeyPath ?? null,
				record.createdAt,
				record.updatedAt,
			);
		}
	}

	private readSecretMap(): WorkspaceSecrets {
		const rows = this.db.prepare("SELECT key, value FROM app_secrets").all() as Array<{ key: string; value: string }>;
		const map: WorkspaceSecrets = {};
		for (const row of rows) {
			const ownerId = String(row.key).replace(/^workspace:/, "");
			try {
				const parsed = JSON.parse(row.value) as { password?: string; passphrase?: string };
				map[ownerId] = parsed && typeof parsed === "object" ? parsed : {};
			} catch {
				map[ownerId] = {};
			}
		}
		return map;
	}

	private writeSecretMap(map: WorkspaceSecrets): void {
		this.db.prepare("DELETE FROM app_secrets").run();
		const insert = this.db.prepare("INSERT INTO app_secrets(key, value, updated_at) VALUES (?, ?, ?)");
		const now = Date.now();
		for (const [ownerId, secret] of Object.entries(map)) {
			if (!secret || typeof secret !== "object") continue;
			insert.run(`workspace:${ownerId}`, JSON.stringify(secret), now);
		}
	}

	async init(): Promise<void> {
		const list = await this.workspaces.read();
		if (list.length === 0) {
			const root = resolve(this.options.defaultWorkspace);
			await mkdir(root, { recursive: true });
			const record: WorkspaceRecord = {
				id: newId("ws"),
				name: basename(root) || "workspace",
				kind: "local",
				path: root,
				createdAt: Date.now(),
			};
			await this.workspaces.write([record]);
		}
		await this.migrateConnections();
	}

	/**
	 * Seed directory-less saved connections from SSH projects that existed before saved connections were
	 * introduced (copies the stored secret under the new connection id; workspaces stay untouched).
	 */
	private async migrateConnections(): Promise<void> {
		const [workspaces, connections, secrets] = await Promise.all([this.workspaces.read(), this.connections.read(), this.secrets.read()]);
		const nextConnections = [...connections];
		const nextSecrets = { ...secrets };
		let connectionsChanged = false;
		let secretsChanged = false;
		let workspacesChanged = false;
		const migratedWorkspaces = workspaces.map((ws) => {
			// Only legacy workspace records (created before `remembered` was persisted) are migrated, and only once.
			if (ws.kind !== "ssh" || !ws.ssh || ws.ssh.remembered !== undefined) return ws;
			workspacesChanged = true;
			const nextWs: WorkspaceRecord = { ...ws, ssh: { ...ws.ssh, remembered: true } };
			const port = ws.ssh.port ?? 22;
			const exists = nextConnections.some(
				(c) =>
					c.host === ws.ssh!.host &&
					c.port === port &&
					c.username === ws.ssh!.username &&
					c.authType === ws.ssh!.authType &&
					(c.privateKeyPath ?? "") === (ws.ssh!.privateKeyPath ?? ""),
			);
			if (exists) return nextWs;
			const id = newId("conn");
			const now = Date.now();
			nextConnections.push({
				id,
				name: `${ws.ssh.username}@${ws.ssh.host}`,
				host: ws.ssh.host,
				port,
				username: ws.ssh.username,
				authType: ws.ssh.authType,
				...(ws.ssh.privateKeyPath ? { privateKeyPath: ws.ssh.privateKeyPath } : {}),
				createdAt: ws.createdAt || now,
				updatedAt: now,
			});
			connectionsChanged = true;
			const wsSecret = secrets[ws.id];
			if (wsSecret && (wsSecret.password || wsSecret.passphrase)) {
				nextSecrets[id] = { ...wsSecret };
				secretsChanged = true;
			}
			return nextWs;
		});
		if (workspacesChanged) await this.workspaces.write(migratedWorkspaces);
		if (connectionsChanged) await this.connections.write(nextConnections);
		if (secretsChanged) await this.secrets.write(nextSecrets);
	}

	async list(): Promise<Workspace[]> {
		const [list, secrets] = await Promise.all([this.workspaces.read(), this.secrets.read()]);
		return list.map((record) => toPublicWorkspace(record, secrets[record.id]));
	}

	async getRecord(id: string): Promise<WorkspaceRecord> {
		const list = await this.workspaces.read();
		const found = list.find((w) => w.id === id);
		if (!found) throw notFound("Workspace");
		return found;
	}

	async create(input: CreateWorkspaceInput): Promise<Workspace> {
		const kind = input.kind ?? (input.ssh ? "ssh" : "local");
		if (kind === "local") {
			if (!input.path) throw badRequest("path is required for local workspaces");
			const abs = resolve(input.path);
			let info;
			try {
				info = await stat(abs);
			} catch {
				throw badRequest(`Directory does not exist: ${abs}`);
			}
			if (!info.isDirectory()) throw badRequest(`Not a directory: ${abs}`);
			const existing = (await this.workspaces.read()).find((w) => w.kind === "local" && w.path === abs);
			if (existing) return toPublicWorkspace(existing);
			const record: WorkspaceRecord = {
				id: newId("ws"),
				name: input.name || basename(abs) || abs,
				kind: "local",
				path: abs,
				createdAt: Date.now(),
			};
			await this.workspaces.update((list) => [...list, record]);
			return toPublicWorkspace(record);
		}

		const ssh = input.ssh;
		if (!ssh) throw badRequest("ssh configuration is required for SSH workspaces");
		const root = normalizeRemoteRoot(ssh.remotePath);
		const creds = await this.resolveSshCredentials(ssh);
		const port = creds.port;
		const remember = ssh.remember !== false;
		// "记住此连接" stores the connection config WITHOUT any directory next to the project.
		const rememberConnection = async (): Promise<void> => {
			if (!remember) return;
			try {
				await this.saveConnection({
					...(ssh.connectionId ? { id: ssh.connectionId } : {}),
					...(ssh.connectionName?.trim() ? { name: ssh.connectionName.trim() } : {}),
					host: creds.host,
					port,
					username: creds.username,
					authType: creds.authType,
					...(creds.password !== undefined ? { password: creds.password } : {}),
					...(creds.privateKeyPath ? { privateKeyPath: creds.privateKeyPath } : {}),
					...(creds.passphrase ? { passphrase: creds.passphrase } : {}),
				});
			} catch (error) {
				console.warn(`[app] failed to save SSH connection: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		const existing = (await this.workspaces.read()).find(
			(w) => w.kind === "ssh" && w.ssh?.host === creds.host && w.ssh?.port === port && w.ssh?.username === creds.username && w.path === root,
		);
		if (existing) {
			if (existing.ssh?.remembered !== remember) {
				const updated: WorkspaceRecord = { ...existing, ssh: { ...existing.ssh!, remembered: remember } };
				await this.workspaces.update((list) => list.map((w) => (w.id === existing.id ? updated : w)));
			}
			await rememberConnection();
			return toPublicWorkspace(existing, (await this.secrets.read())[existing.id]);
		}
		const config: SshConfigInput = {
			host: creds.host,
			port,
			username: creds.username,
			authType: creds.authType,
			...(creds.password !== undefined ? { password: creds.password } : {}),
			...(creds.privateKeyPath ? { privateKeyPath: creds.privateKeyPath } : {}),
			...(creds.passphrase ? { passphrase: creds.passphrase } : {}),
			remotePath: ssh.remotePath,
		};
		const test = await this.testConnection(config);
		if (!test.ok) throw badRequest(test.message);
		// Default project name = the selected remote folder's name (fallback to user@host for "/").
		const folderName = posix.basename(root);
		const defaultName = folderName && folderName !== "/" && folderName !== "." ? folderName : `${creds.username}@${creds.host}`;
		const record: WorkspaceRecord = {
			id: newId("ws"),
			name: input.name?.trim() || defaultName,
			kind: "ssh",
			path: root,
			createdAt: Date.now(),
			ssh: {
				host: creds.host,
				port,
				username: creds.username,
				authType: creds.authType,
				...(creds.privateKeyPath ? { privateKeyPath: creds.privateKeyPath } : {}),
				hasSecret: false,
				remembered: remember,
			},
		};
		const secret = { password: creds.password, passphrase: creds.passphrase };
		await this.secrets.update((all) => ({ ...all, [record.id]: secret }));
		await this.workspaces.update((list) => [...list, record]);
		await rememberConnection();
		return toPublicWorkspace(record, secret);
	}

	/** Rename a project (display name only; path, credentials and conversations are untouched). */
	async rename(id: string, name: string): Promise<Workspace> {
		return this.update(id, { name });
	}

	/** Update a project's display name and/or archive state. */
	async update(id: string, input: { name?: string; archived?: boolean }): Promise<Workspace> {
		const list = await this.workspaces.read();
		const current = list.find((w) => w.id === id);
		if (!current) throw notFound("Workspace");
		const updated: WorkspaceRecord = { ...current };
		if (input.name !== undefined) {
			const trimmed = input.name.trim();
			if (!trimmed) throw badRequest("Workspace name is required");
			updated.name = trimmed;
		}
		if (input.archived === true) updated.archivedAt = current.archivedAt ?? Date.now();
		else if (input.archived === false) delete updated.archivedAt;
		await this.workspaces.write(list.map((w) => (w.id === id ? updated : w)));
		return toPublicWorkspace(updated, (await this.secrets.read())[id]);
	}

	/**
	 * "以项目打开": open a folder inside an existing workspace as its own project. Local workspaces create a
	 * local project at the resolved sub-folder; SSH workspaces reuse the same connection credentials (and
	 * saved connection) with the sub-folder as the new remote root. Existing projects are returned as-is.
	 */
	async openSubfolder(id: string, relPath: string): Promise<Workspace> {
		const record = await this.getRecord(id);
		const rel = relPath.replace(/\\/g, "/").replace(/^\/+/, "").trim();
		if (!rel || rel === ".") return toPublicWorkspace(record, (await this.secrets.read())[record.id]);
		if (record.kind === "local") {
			const abs = resolveLocalInside(record.path, rel);
			let info;
			try {
				info = await stat(abs);
			} catch {
				throw badRequest(`Directory does not exist: ${abs}`);
			}
			if (!info.isDirectory()) throw badRequest(`Not a directory: ${abs}`);
			return this.create({ kind: "local", path: abs });
		}
		const abs = resolveRemoteInside(record.path, rel);
		return this.openRemoteDirectory(record, abs);
	}

	/**
	 * "以项目打开" from the right-sidebar file manager: open any absolute folder on the workspace host
	 * (inside or outside the current project root) as its own project.
	 */
	async openDirectory(id: string, targetPath: string): Promise<Workspace> {
		const record = await this.getRecord(id);
		if (record.kind === "local") {
			const abs = resolve(targetPath.replace(/\\/g, "/"));
			return this.create({ kind: "local", path: abs });
		}
		return this.openRemoteDirectory(record, normalizeRemoteRoot(targetPath));
	}

	private async openRemoteDirectory(record: WorkspaceRecord, abs: string): Promise<Workspace> {
		if (!record.ssh) throw new HttpError(500, "SSH workspace is missing connection info");
		const secret = (await this.secrets.read())[record.id];
		const ssh: SshWorkspaceInput = {
			host: record.ssh.host,
			port: record.ssh.port,
			username: record.ssh.username,
			authType: record.ssh.authType,
			remotePath: abs,
			remember: true,
			...(record.ssh.authType === "privateKey"
				? { privateKeyPath: record.ssh.privateKeyPath ?? "", ...(secret?.passphrase ? { passphrase: secret.passphrase } : {}) }
				: { password: secret?.password ?? "" }),
		};
		return this.create({ kind: "ssh", ssh });
	}

	/** Context for the file-manager browser: host filesystem root + (for SSH) the shared connection. */
	async getHostContext(
		id: string,
	): Promise<{ kind: "local"; root: string } | { kind: "ssh"; root: string; conn: SshConnection }> {
		const record = await this.getRecord(id);
		if (record.kind === "local") return { kind: "local", root: resolve(record.path) };
		return { kind: "ssh", root: normalizeRemoteRoot(record.path), conn: await this.getSshConnection(record) };
	}

	// ---------- saved remote connections (directory-less connection configs) ----------

	async listConnections(): Promise<SshConnectionInfo[]> {
		const [connections, secrets] = await Promise.all([this.connections.read(), this.secrets.read()]);
		return connections
			.map((c) => toPublicConnection(c, secrets[c.id]))
			.sort((a, b) => a.name.localeCompare(b.name) || a.host.localeCompare(b.host));
	}

	/** Insert or update a saved connection (matched by id, or by host/port/user/auth when no id is given). */
	async saveConnection(input: SaveSshConnectionInput): Promise<SshConnectionInfo> {
		const host = input.host.trim();
		const username = input.username.trim();
		if (!host) throw badRequest("host is required");
		if (!username) throw badRequest("username is required");
		const port = input.port ?? 22;
		const privateKeyPath = input.authType === "privateKey" ? input.privateKeyPath?.trim() : undefined;
		if (input.authType === "privateKey" && !privateKeyPath) throw badRequest("privateKeyPath is required for privateKey auth");
		const [connections, secrets] = await Promise.all([this.connections.read(), this.secrets.read()]);
		const existing =
			(input.id ? connections.find((c) => c.id === input.id) : undefined) ??
			connections.find(
				(c) =>
					c.host === host &&
					c.port === port &&
					c.username === username &&
					c.authType === input.authType &&
					(c.privateKeyPath ?? "") === (privateKeyPath ?? ""),
			);
		const existingSecret = existing ? secrets[existing.id] : undefined;
		if (input.authType === "password" && !input.password && !existingSecret?.password) {
			throw badRequest("password is required for password auth");
		}
		const now = Date.now();
		const record: SshConnectionRecord = {
			id: existing?.id ?? newId("conn"),
			name: input.name?.trim() || existing?.name || `${username}@${host}`,
			host,
			port,
			username,
			authType: input.authType,
			...(privateKeyPath ? { privateKeyPath } : {}),
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};
		await this.connections.update((list) => (existing ? list.map((c) => (c.id === record.id ? record : c)) : [...list, record]));
		const passphrase = input.passphrase ?? existingSecret?.passphrase;
		const secret =
			input.authType === "password"
				? { password: input.password || existingSecret?.password || "" }
				: { ...(passphrase ? { passphrase } : {}) };
		await this.secrets.update((all) => ({ ...all, [record.id]: secret }));
		return toPublicConnection(record, secret);
	}

	/** Remove a saved connection config (projects opened from it keep their own workspace record + secret). */
	async removeConnection(id: string): Promise<void> {
		const connections = await this.connections.read();
		if (!connections.some((c) => c.id === id)) throw notFound("SSH connection");
		await this.connections.write(connections.filter((c) => c.id !== id));
		await this.secrets.update((all) => {
			const next = { ...all };
			delete next[id];
			return next;
		});
	}

	/** Resolve either a saved connection id or explicit credentials into a concrete SSH connection config. */
	private async resolveSshCredentials(input: {
		connectionId?: string;
		host?: string;
		port?: number;
		username?: string;
		authType?: "password" | "privateKey";
		password?: string;
		privateKeyPath?: string;
		passphrase?: string;
	}): Promise<SshConnectionConfig> {
		if (input.connectionId) {
			const connections = await this.connections.read();
			const conn = connections.find((c) => c.id === input.connectionId);
			if (!conn) throw notFound("SSH connection");
			const secret = (await this.secrets.read())[conn.id];
			return {
				host: conn.host,
				port: conn.port,
				username: conn.username,
				authType: conn.authType,
				...(conn.authType === "password"
					? { password: secret?.password ?? "" }
					: { privateKeyPath: conn.privateKeyPath, ...(secret?.passphrase ? { passphrase: secret.passphrase } : {}) }),
			};
		}
		const host = input.host?.trim() ?? "";
		const username = input.username?.trim() ?? "";
		if (!host) throw badRequest("host is required");
		if (!username) throw badRequest("username is required");
		const port = input.port ?? 22;
		const authType = input.authType ?? "password";
		if (authType === "privateKey") {
			const privateKeyPath = input.privateKeyPath?.trim();
			if (!privateKeyPath) throw badRequest("privateKeyPath is required for privateKey auth");
			return { host, port, username, authType, privateKeyPath, ...(input.passphrase ? { passphrase: input.passphrase } : {}) };
		}
		if (!input.password) throw badRequest("password is required for password auth");
		return { host, port, username, authType, password: input.password };
	}

	async remove(id: string): Promise<void> {
		const list = await this.workspaces.read();
		if (!list.some((w) => w.id === id)) throw notFound("Workspace");
		const conn = this.sshConnections.get(id);
		if (conn) {
			conn.dispose();
			this.sshConnections.delete(id);
		}
		await this.workspaces.write(list.filter((w) => w.id !== id));
		await this.secrets.update((all) => {
			const next = { ...all };
			delete next[id];
			return next;
		});
	}

	async testConnection(ssh: SshConfigInput): Promise<ConnectionTestResult> {
		const port = ssh.port ?? 22;
		const conn = new SshConnection(
			{
				host: ssh.host,
				port,
				username: ssh.username,
				authType: ssh.authType,
				password: ssh.password,
				privateKeyPath: ssh.privateKeyPath,
				passphrase: ssh.passphrase,
			},
			this.knownHosts,
		);
		try {
			const sftp = await conn.getSftp();
			const remotePath = normalizeRemoteRoot(ssh.remotePath);
			const info = await new Promise<any>((resolvePromise, rejectPromise) => {
				sftp.stat(remotePath, (err: Error | null | undefined, stats: any) => (err ? rejectPromise(err) : resolvePromise(stats)));
			});
			if (!info.isDirectory?.()) return { ok: false, message: `Remote path is not a directory: ${remotePath}` };
			return { ok: true, message: `Connected to ${ssh.host}:${port}; remote directory is accessible.` };
		} catch (error) {
			const message = describeError(error);
			return { ok: false, message: `SSH connection failed: ${message}` };
		} finally {
			conn.dispose();
		}
	}

	/** List directories on the local machine (folder picker for new local workspaces). `path: ""` is the Windows drives view. */
	async browseLocalDirectories(input: LocalBrowseInput): Promise<LocalDirectoryListing> {
		const requested = input.path?.trim();
		const roots: { name: string; path: string }[] = [];
		if (process.platform === "win32") {
			for (let code = 65; code <= 90; code++) {
				const letter = String.fromCharCode(code);
				const root = `${letter}:\\`;
				try {
					if (existsSync(root)) roots.push({ name: `${letter}:`, path: root });
				} catch {
					// Ignore unavailable drives.
				}
			}
		} else {
			roots.push({ name: "/", path: "/" });
		}
		if (process.platform === "win32" && input.path !== undefined && requested === "") {
			return { path: "", parent: null, directories: roots, files: [], roots };
		}
		const target = requested ? resolve(requested) : resolve(homedir());
		let info;
		try {
			info = await stat(target);
		} catch (error) {
			throw badRequest(`目录不存在或无法访问：${target}（${describeError(error)}）`);
		}
		if (!info.isDirectory()) throw badRequest(`Not a directory: ${target}`);
		const entries = await readdir(target, { withFileTypes: true });
		const byName = (a: { name: string }, b: { name: string }) => {
			const aHidden = a.name.startsWith(".");
			const bHidden = b.name.startsWith(".");
			if (aHidden !== bHidden) return aHidden ? 1 : -1;
			return a.name.localeCompare(b.name);
		};
		const directories = entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
			.sort(byName);
		const files = entries
			.filter((entry) => entry.isFile())
			.map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
			.sort(byName);
		const parentDir = dirname(target);
		const parent = parentDir === target ? (process.platform === "win32" ? "" : null) : parentDir;
		return { path: target, parent, directories, files, roots };
	}

	/** List candidate private keys in the server host's ~/.ssh directory (excludes .pub and non-key files). */
	async listSshPrivateKeys(): Promise<{ directory: string; keys: { name: string; path: string }[] }> {
		const directory = join(homedir(), ".ssh");
		const NON_KEY_FILES = new Set(["known_hosts", "known_hosts.old", "authorized_keys", "authorized_keys2", "config", "environment", "rc"]);
		const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
		const keys = entries
			.filter((entry) => entry.isFile() && !entry.name.endsWith(".pub") && !NON_KEY_FILES.has(entry.name))
			.map((entry) => ({ name: entry.name, path: join(directory, entry.name) }))
			.sort((a, b) => {
				const aDefault = /^(id_|identity)/.test(a.name) ? 0 : 1;
				const bDefault = /^(id_|identity)/.test(b.name) ? 0 : 1;
				return aDefault !== bDefault ? aDefault - bDefault : a.name.localeCompare(b.name);
			});
		return { directory, keys };
	}

	/** Create a folder inside a local directory and return the refreshed listing of its parent (folder picker). */
	async createLocalDirectory(input: LocalMkdirInput): Promise<LocalDirectoryListing> {
		const parent = resolve(input.path);
		const name = input.name.trim();
		if (!name || name === "." || name === ".." || /[\\/]/.test(name) || /[<>:"|?*\0]/.test(name)) {
			throw badRequest("Invalid folder name");
		}
		const parentInfo = await stat(parent).catch(() => null);
		if (!parentInfo || !parentInfo.isDirectory()) throw badRequest(`Directory does not exist: ${parent}`);
		const target = join(parent, name);
		try {
			await mkdir(target);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === "EEXIST") throw badRequest(`文件夹已存在：${name}`);
			throw badRequest(`创建文件夹失败：${describeError(error)}`);
		}
		return this.browseLocalDirectories({ path: parent });
	}

	/** List directories on a remote host (explicit credentials or a saved connection id) for the folder picker. */
	async browseRemoteDirectories(ssh: SshBrowseInput): Promise<SshDirectoryListing> {
		const creds = await this.resolveSshCredentials(ssh);
		const conn = new SshConnection({ ...creds }, this.knownHosts);
		try {
			const sftp = await conn.getSftp();
			const requested = ssh.remotePath?.trim();
			let dir: string;
			if (requested) {
				dir = normalizeRemoteRoot(requested);
			} else {
				dir = await new Promise<string>((resolvePromise, rejectPromise) => {
					sftp.realpath(".", (err: Error | null | undefined, p: string) => {
						if (err) rejectPromise(err);
						else resolvePromise(posix.normalize(p || "/"));
					});
				});
			}
			const info = await new Promise<any>((resolvePromise, rejectPromise) => {
				sftp.stat(dir, (err: Error | null | undefined, stats: any) => (err ? rejectPromise(err) : resolvePromise(stats)));
			});
			if (!info.isDirectory?.()) throw badRequest(`Remote path is not a directory: ${dir}`);
			const items = await new Promise<any[]>((resolvePromise, rejectPromise) => {
				sftp.readdir(dir, (err: Error | null | undefined, list: any[]) => (err ? rejectPromise(err) : resolvePromise(list ?? [])));
			});
			const directories = items
				.filter((item) => item.filename !== "." && item.filename !== ".." && item.attrs?.isDirectory?.())
				.map((item) => ({ name: String(item.filename), path: posix.join(dir, String(item.filename)) }))
				.sort((a, b) => {
					const aHidden = a.name.startsWith(".");
					const bHidden = b.name.startsWith(".");
					if (aHidden !== bHidden) return aHidden ? 1 : -1;
					return a.name.localeCompare(b.name);
				});
			const parent = posix.dirname(dir);
			return { path: dir, parent: parent === dir ? null : parent, directories };
		} catch (error) {
			if (error instanceof HttpError) throw error;
			throw badRequest(`SSH 目录读取失败：${describeError(error)}`);
		} finally {
			conn.dispose();
		}
	}

	async getFs(id: string): Promise<ProjectFs> {
		const record = await this.getRecord(id);
		if (record.kind === "local") return new LocalProjectFs(record.path);
		return new SshProjectFs(record.path, await this.getSshConnection(record));
	}

	/**
	 * Build an execution backend for a workspace. `access: "full"` (full-permission conversation)
	 * removes the workspace path boundary for file tools and shell cwd; the default stays confined.
	 */
	async getBackend(id: string, access: "workspace" | "full" = "workspace"): Promise<ExecutionBackend> {
		const record = await this.getRecord(id);
		const full = access === "full";
		if (record.kind === "local") {
			const shell = resolveLocalShell();
			return new LocalExecutionBackend(record.path, {
				pathGuard: full ? () => true : createLocalPathGuard(record.path),
				...(shell ? { shell } : {}),
			});
		}
		return new SshExecutionBackend(record.path, await this.getSshConnection(record), full);
	}

	async getRoot(id: string): Promise<string> {
		return (await this.getRecord(id)).path;
	}

	/** Open an interactive shell on a remote SSH workspace (local terminals use node-pty in the terminal module). */
	async openRemoteShell(id: string, cols: number, rows: number) {
		const record = await this.getRecord(id);
		if (record.kind !== "ssh") throw badRequest("Workspace is not an SSH workspace");
		const conn = await this.getSshConnection(record);
		return conn.shell(cols, rows);
	}

	async getKind(id: string): Promise<"local" | "ssh"> {
		return (await this.getRecord(id)).kind;
	}

	close(): void {
		for (const conn of this.sshConnections.values()) conn.dispose();
		this.sshConnections.clear();
	}

	private async getSshConnection(record: WorkspaceRecord): Promise<SshConnection> {
		const cached = this.sshConnections.get(record.id);
		if (cached) return cached;
		if (!record.ssh) throw new HttpError(500, "SSH workspace is missing connection info");
		const secret = (await this.secrets.read())[record.id];
		const config: SshConnectionConfig = {
			host: record.ssh.host,
			port: record.ssh.port,
			username: record.ssh.username,
			authType: record.ssh.authType,
			privateKeyPath: record.ssh.privateKeyPath,
			password: secret?.password,
			passphrase: secret?.passphrase,
		};
		const conn = new SshConnection(config, this.knownHosts);
		this.sshConnections.set(record.id, conn);
		return conn;
	}

}

export { createLocalPathGuard };
