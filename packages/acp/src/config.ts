import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "./store.js";
import type { AgentDialect, GatewayConfig, GatewayLimits, PermissionPolicy, ProfileConfig } from "./types.js";

export const DEFAULT_LIMITS: GatewayLimits = {
	maxDepth: 3,
	maxConcurrent: 4,
	taskTimeoutMs: 10 * 60 * 1000,
	permissionTimeoutMs: 5 * 60 * 1000,
	maxOutputChars: 600_000,
	maxEvents: 200,
	retainTasks: 200,
	waitMaxSec: 85,
};

export function defaultHome(): string {
	return process.env.ACP_GATEWAY_HOME?.trim() || join(homedir(), ".acp-gateway");
}

export function configPath(home = defaultHome()): string {
	return join(home, "config.json");
}

export function defaultConfig(): GatewayConfig {
	return {
		host: "127.0.0.1",
		port: Number(process.env.ACP_GATEWAY_PORT) || 8799,
		token: randomBytes(24).toString("hex"),
		cwd: process.cwd(),
		profiles: [],
		limits: { ...DEFAULT_LIMITS },
		delegateMcpEnabled: true,
	};
}

function positiveNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeLimits(raw: unknown): GatewayLimits {
	const source = raw && typeof raw === "object" ? (raw as Partial<GatewayLimits>) : {};
	return {
		maxDepth: typeof source.maxDepth === "number" && Number.isInteger(source.maxDepth) && source.maxDepth >= 0 ? source.maxDepth : DEFAULT_LIMITS.maxDepth,
		maxConcurrent: Math.floor(positiveNumber(source.maxConcurrent, DEFAULT_LIMITS.maxConcurrent)),
		taskTimeoutMs: Math.floor(positiveNumber(source.taskTimeoutMs, DEFAULT_LIMITS.taskTimeoutMs)),
		permissionTimeoutMs: Math.floor(positiveNumber(source.permissionTimeoutMs, DEFAULT_LIMITS.permissionTimeoutMs)),
		maxOutputChars: Math.floor(positiveNumber(source.maxOutputChars, DEFAULT_LIMITS.maxOutputChars)),
		maxEvents: Math.floor(positiveNumber(source.maxEvents, DEFAULT_LIMITS.maxEvents)),
		retainTasks: Math.floor(positiveNumber(source.retainTasks, DEFAULT_LIMITS.retainTasks)),
		// App's MCP client times out tools/call after 120s; keep acp_wait safely below that budget.
		waitMaxSec: Math.min(90, Math.floor(positiveNumber(source.waitMaxSec, DEFAULT_LIMITS.waitMaxSec))),
	};
}

function normalizePolicy(value: unknown): PermissionPolicy {
	return value === "ask" || value === "deny" || value === "allow" ? value : "ask";
}

function normalizeDialect(value: unknown): AgentDialect | undefined {
	if (value === "antigravity" || value === "agy") return "antigravity";
	return undefined;
}

function normalizeProfile(raw: unknown): ProfileConfig | null {
	if (!raw || typeof raw !== "object") return null;
	const item = raw as Record<string, unknown>;
	if (typeof item.id !== "string" || !item.id.trim()) return null;
	if (typeof item.command !== "string" || !item.command.trim()) return null;
	const env: Record<string, string> = {};
	if (item.env && typeof item.env === "object" && !Array.isArray(item.env)) {
		for (const [key, value] of Object.entries(item.env as Record<string, unknown>)) {
			if (!key.trim()) continue;
			env[key] = String(value);
		}
	}
	const profile: ProfileConfig = {
		id: item.id.trim(),
		command: item.command.trim(),
		args: Array.isArray(item.args) ? item.args.map(String) : [],
		permissionPolicy: normalizePolicy(item.permissionPolicy),
	};
	if (typeof item.name === "string" && item.name.trim()) profile.name = item.name.trim();
	if (typeof item.description === "string" && item.description.trim()) profile.description = item.description.trim();
	if (typeof item.cwd === "string" && item.cwd.trim()) profile.cwd = item.cwd.trim();
	if (typeof item.authMethodId === "string" && item.authMethodId.trim()) profile.authMethodId = item.authMethodId.trim();
	if (typeof item.maxConcurrent === "number" && Number.isInteger(item.maxConcurrent) && item.maxConcurrent > 0) profile.maxConcurrent = item.maxConcurrent;
	if (Object.keys(env).length > 0) profile.env = env;
	const dialect = normalizeDialect(item.dialect);
	if (dialect) profile.dialect = dialect;
	return profile;
}

function normalizeConfig(raw: Partial<GatewayConfig>): GatewayConfig {
	const base = defaultConfig();
	const profiles: ProfileConfig[] = [];
	const seen = new Set<string>();
	if (Array.isArray(raw.profiles)) {
		for (const item of raw.profiles) {
			const profile = normalizeProfile(item);
			if (!profile || seen.has(profile.id)) continue;
			seen.add(profile.id);
			profiles.push(profile);
		}
	}
	const port = typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535 ? raw.port : base.port;
	return {
		host: typeof raw.host === "string" && raw.host.trim() ? raw.host.trim() : base.host,
		port,
		token: typeof raw.token === "string" && raw.token.trim() ? raw.token.trim() : base.token,
		cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : base.cwd,
		profiles,
		limits: normalizeLimits(raw.limits),
		delegateMcpEnabled: raw.delegateMcpEnabled !== false,
	};
}

export async function loadConfig(home = defaultHome()): Promise<GatewayConfig> {
	const store = new JsonStore<GatewayConfig>(configPath(home), defaultConfig);
	const loaded = normalizeConfig(await store.read());
	// Persist the normalized form. This also heals a missing/corrupt config so the daemon and
	// the MCP adapter agree on the same generated token/port.
	await store.write(loaded);
	return loaded;
}

export async function saveConfig(config: GatewayConfig, home = defaultHome()): Promise<void> {
	const store = new JsonStore<GatewayConfig>(configPath(home), defaultConfig);
	await store.write(normalizeConfig(config));
}
