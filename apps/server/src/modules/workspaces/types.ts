import type { FileEntry, SshConnectionInfo, Workspace, WorkspaceKind, SshWorkspaceInfo } from "@app/protocol";

/** Internal persistence record (never sent to the client as-is). */
export interface WorkspaceRecord {
	id: string;
	name: string;
	kind: WorkspaceKind;
	path: string;
	createdAt: number;
	archivedAt?: number;
	ssh?: SshWorkspaceInfo & { port: number; remembered?: boolean };
}

/** Saved remote connection config without any directory (host/port/username/auth only). */
export interface SshConnectionRecord {
	id: string;
	name: string;
	host: string;
	port: number;
	username: string;
	authType: "password" | "privateKey";
	privateKeyPath?: string;
	createdAt: number;
	updatedAt: number;
}

export interface WorkspaceSecrets {
	[ownerId: string]: { password?: string; passphrase?: string };
}

export interface SshConnectionConfig {
	host: string;
	port: number;
	username: string;
	authType: "password" | "privateKey";
	password?: string;
	privateKeyPath?: string;
	passphrase?: string;
}

/** Host-level filesystem view of a workspace (local directory or remote SFTP root). */
export interface ProjectFs {
	readonly kind: WorkspaceKind;
	readonly root: string;
	list(relPath: string): Promise<FileEntry[]>;
	read(relPath: string): Promise<
		| { kind: "text"; size: number; content: string; truncated: boolean }
		| { kind: "image"; size: number; dataUrl: string }
		| { kind: "binary"; size: number }
	>;
	write(relPath: string, content: string): Promise<void>;
	writeBinary(relPath: string, data: Buffer): Promise<void>;
	readBinary(relPath: string): Promise<Buffer>;
	mkdir(relPath: string): Promise<void>;
	rename(fromRel: string, toRel: string): Promise<void>;
	copy(fromRel: string, toRel: string): Promise<void>;
	remove(relPath: string): Promise<void>;
}

export const MAX_BINARY_BYTES = 50 * 1024 * 1024;

export function toPublicWorkspace(record: WorkspaceRecord, secrets?: { password?: string; passphrase?: string }): Workspace {
	const { ssh, ...rest } = record;
	if (!ssh) return { ...rest };
	return {
		...rest,
		ssh: {
			host: ssh.host,
			port: ssh.port,
			username: ssh.username,
			authType: ssh.authType,
			...(ssh.privateKeyPath ? { privateKeyPath: ssh.privateKeyPath } : {}),
			hasSecret: Boolean(secrets?.password || secrets?.passphrase),
		},
	};
}

export function toPublicConnection(record: SshConnectionRecord, secret?: { password?: string; passphrase?: string }): SshConnectionInfo {
	return {
		id: record.id,
		name: record.name,
		host: record.host,
		port: record.port,
		username: record.username,
		authType: record.authType,
		...(record.privateKeyPath ? { privateKeyPath: record.privateKeyPath } : {}),
		hasSecret: Boolean(secret?.password || secret?.passphrase),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
	};
}
