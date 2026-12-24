import type { PermissionPolicy, ProfileConfig } from "./types.js";

export const DEFAULT_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export interface RegistryBinaryTarget {
	archive?: string;
	cmd?: string;
	args?: string[];
	env?: Record<string, string>;
	sha256?: string;
}

export interface RegistryDistribution {
	binary?: Record<string, RegistryBinaryTarget>;
	npx?: { package: string; args?: string[]; env?: Record<string, string> };
	uvx?: { package: string; args?: string[]; env?: Record<string, string> };
}

export interface RegistryAgent {
	id: string;
	name?: string;
	version?: string;
	description?: string;
	repository?: string;
	website?: string;
	license?: string;
	distribution?: RegistryDistribution;
}

export interface RegistryIndex {
	version?: string;
	agents: RegistryAgent[];
}

export interface RegistryProfileOptions {
	id?: string;
	name?: string;
	policy?: PermissionPolicy;
	description?: string;
	cwd?: string;
	maxConcurrent?: number;
	authMethodId?: string;
	env?: Record<string, string>;
	/** Path to an already-extracted binary (overrides npx/uvx and uses the platform target's args/env). */
	binary?: string;
	/** Explicit argv override for --binary. */
	args?: string[];
}

export type RegistryProfileResult =
	| { ok: true; source: "npx" | "uvx" | "binary"; profile: ProfileConfig }
	| {
			ok: false;
			reason: "binary-only";
			message: string;
			target: string | null;
			targetInfo?: RegistryBinaryTarget;
			binaries: Array<{ platform: string; archive?: string; cmd?: string; sha256?: string; args?: string[] }>;
	  };

function isMuslLinux(): boolean {
	if (process.platform !== "linux") return false;
	try {
		const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
		return !report?.header?.glibcVersionRuntime;
	} catch {
		return false;
	}
}

/** The registry's platform key for this host, e.g. windows-x86_64, darwin-aarch64, linux-x86_64-musl. */
export function registryTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch, musl = isMuslLinux()): string | null {
	const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
	const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : null;
	if (!cpu || !os) return null;
	return `${os}-${cpu}${os === "linux" && musl ? "-musl" : ""}`;
}

export function normalizeRegistry(raw: unknown): RegistryIndex {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("ACP Registry response is not a JSON object");
	const record = raw as Record<string, unknown>;
	if (!Array.isArray(record.agents)) throw new Error("ACP Registry response has no agents array");
	const agents: RegistryAgent[] = [];
	for (const item of record.agents) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const entry = item as Record<string, unknown>;
		if (typeof entry.id !== "string" || !entry.id.trim()) continue;
		const distribution = entry.distribution && typeof entry.distribution === "object" ? (entry.distribution as RegistryDistribution) : {};
		agents.push({
			id: entry.id.trim(),
			...(typeof entry.name === "string" ? { name: entry.name } : {}),
			...(typeof entry.version === "string" ? { version: entry.version } : {}),
			...(typeof entry.description === "string" ? { description: entry.description } : {}),
			...(typeof entry.repository === "string" ? { repository: entry.repository } : {}),
			...(typeof entry.website === "string" ? { website: entry.website } : {}),
			...(typeof entry.license === "string" ? { license: entry.license } : {}),
			distribution,
		});
	}
	return { ...(typeof record.version === "string" ? { version: record.version } : {}), agents };
}

export async function fetchRegistry(url = process.env.ACP_GATEWAY_REGISTRY_URL?.trim() || DEFAULT_REGISTRY_URL): Promise<RegistryIndex> {
	let response: Response;
	try {
		response = await fetch(url, {
			headers: { Accept: "application/json", "User-Agent": "app-acp-gateway" },
			signal: AbortSignal.timeout(20_000),
		});
	} catch (error) {
		throw new Error(`failed to fetch ACP Registry (${error instanceof Error ? error.message : String(error)})`);
	}
	if (!response.ok) throw new Error(`ACP Registry request failed (HTTP ${response.status})`);
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		throw new Error("ACP Registry returned invalid JSON");
	}
	return normalizeRegistry(parsed);
}

export function buildRegistryProfile(
	agent: RegistryAgent,
	options: RegistryProfileOptions = {},
	target: string | null = registryTarget(),
): RegistryProfileResult {
	const id = options.id?.trim() || agent.id;
	const base: Pick<ProfileConfig, "id" | "name" | "description" | "permissionPolicy" | "cwd" | "maxConcurrent" | "authMethodId"> = {
		id,
		name: options.name?.trim() || agent.name || agent.id,
		description: options.description?.trim() || agent.description || undefined,
		permissionPolicy: options.policy ?? "ask",
		...(options.cwd ? { cwd: options.cwd } : {}),
		...(options.maxConcurrent ? { maxConcurrent: options.maxConcurrent } : {}),
		...(options.authMethodId ? { authMethodId: options.authMethodId } : {}),
	};
	const distribution = agent.distribution ?? {};
	const extraEnv = options.env ?? {};
	const binaryTarget = target ? distribution.binary?.[target] : undefined;

	if (options.binary) {
		const env = { ...(binaryTarget?.env ?? {}), ...extraEnv };
		return {
			ok: true,
			source: "binary",
			profile: {
				...base,
				command: options.binary,
				args: options.args ?? binaryTarget?.args ?? [],
				...(Object.keys(env).length > 0 ? { env } : {}),
			},
		};
	}

	if (distribution.npx && typeof distribution.npx.package === "string" && distribution.npx.package.trim()) {
		const env = { ...(distribution.npx.env ?? {}), ...extraEnv };
		return {
			ok: true,
			source: "npx",
			profile: {
				...base,
				command: "npx",
				args: ["-y", distribution.npx.package.trim(), ...(distribution.npx.args ?? [])],
				...(Object.keys(env).length > 0 ? { env } : {}),
			},
		};
	}

	if (distribution.uvx && typeof distribution.uvx.package === "string" && distribution.uvx.package.trim()) {
		const env = { ...(distribution.uvx.env ?? {}), ...extraEnv };
		return {
			ok: true,
			source: "uvx",
			profile: {
				...base,
				command: "uvx",
				args: [distribution.uvx.package.trim(), ...(distribution.uvx.args ?? [])],
				...(Object.keys(env).length > 0 ? { env } : {}),
			},
		};
	}

	const binaries = Object.entries(distribution.binary ?? {}).map(([platform, info]) => ({
		platform,
		...(info?.archive ? { archive: info.archive } : {}),
		...(info?.cmd ? { cmd: info.cmd } : {}),
		...(info?.sha256 ? { sha256: info.sha256 } : {}),
		...(info?.args ? { args: info.args } : {}),
	}));
	const hint = binaryTarget?.archive
		? `Download/extract ${binaryTarget.archive}${binaryTarget.sha256 ? ` (sha256 ${binaryTarget.sha256})` : ""} and register the extracted command:\n  acp-gw profiles add-from-registry ${agent.id} --binary <absolute-path-to-${binaryTarget.cmd ?? "executable"}>`
		: `No npx/uvx distribution is published, and no binary is listed for this platform${target ? ` (${target})` : ""}.`;
	return {
		ok: false,
		reason: "binary-only",
		message: `Agent "${agent.id}" has no npx/uvx distribution. ${hint}`,
		target,
		targetInfo: binaryTarget,
		binaries,
	};
}
