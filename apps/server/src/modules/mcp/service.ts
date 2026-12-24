import type { McpServerRecord, McpServerTestResult, McpToolInfo } from "@app/protocol";
import type { SettingsService } from "../settings/service.js";
import { describeError } from "../../infra/errors.js";
import { createMcpClient, type McpClient } from "./client.js";

export interface RuntimeMcpTool {
	serverId: string;
	serverName: string;
	name: string;
	registeredName: string;
	description: string;
	parameters: Record<string, unknown>;
}

export interface RuntimeMcpToolError {
	serverId: string;
	serverName: string;
	error: string;
}

interface CachedServer {
	key: string;
	client: McpClient;
	tools: McpToolInfo[];
}

function sanitizeName(value: string): string {
	return value.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "tool";
}

/**
 * MCP server manager: connects lazily to enabled servers (stdio / Streamable HTTP), caches tool catalogs,
 * exposes tool calls for the chat runtime and connection tests for the settings UI.
 */
export class McpService {
	private readonly cache = new Map<string, CachedServer>();

	constructor(private readonly settings: SettingsService) {}

	private configKey(server: McpServerRecord): string {
		return JSON.stringify([server.transport, server.command ?? "", server.args ?? "", server.env ?? "", server.url ?? ""]);
	}

	private async ensure(server: McpServerRecord): Promise<CachedServer> {
		const key = this.configKey(server);
		const existing = this.cache.get(server.id);
		if (existing && existing.key === key) return existing;
		if (existing) {
			existing.client.close();
			this.cache.delete(server.id);
		}
		const client = createMcpClient(server);
		try {
			const tools = await client.connectAndListTools();
			const entry: CachedServer = { key, client, tools };
			this.cache.set(server.id, entry);
			return entry;
		} catch (error) {
			client.close();
			throw error instanceof Error ? error : new Error(String(error));
		}
	}

	/** One-off connection test (does not touch the cache). */
	async testServer(server: McpServerRecord): Promise<McpServerTestResult> {
		const client = createMcpClient(server);
		try {
			const tools = await client.connectAndListTools();
			return { ok: true, tools };
		} catch (error) {
			return { ok: false, tools: [], error: describeError(error) };
		} finally {
			client.close();
		}
	}

	/** Close all cached connections (called after settings change). */
	reload(): void {
		for (const entry of this.cache.values()) entry.client.close();
		this.cache.clear();
	}

	shutdown(): void {
		this.reload();
	}

	/** Tools of all enabled servers, with collision-safe function names for the engine ToolRegistry. */
	async getRuntimeTools(): Promise<RuntimeMcpTool[]> {
		return (await this.getRuntimeToolsDetailed()).tools;
	}

	/** Same as getRuntimeTools, plus per-server connection errors (shown by Settings → 工具管理). */
	async getRuntimeToolsDetailed(): Promise<{ tools: RuntimeMcpTool[]; errors: RuntimeMcpToolError[] }> {
		const settings = await this.settings.get();
		const out: RuntimeMcpTool[] = [];
		const errors: RuntimeMcpToolError[] = [];
		const used = new Set<string>();
		for (const server of settings.mcpServers) {
			if (!server.enabled) continue;
			let entry: CachedServer;
			try {
				entry = await this.ensure(server);
			} catch (error) {
				const message = describeError(error);
				console.warn(`[app] MCP server "${server.name}" unavailable: ${message}`);
				errors.push({ serverId: server.id, serverName: server.name, error: message });
				continue;
			}
			for (const tool of entry.tools) {
				let registered = `mcp__${sanitizeName(server.name)}__${sanitizeName(tool.name)}`.slice(0, 64);
				if (used.has(registered)) {
					const suffix = `_${sanitizeName(server.id).slice(-4)}`;
					registered = `${registered.slice(0, 64 - suffix.length)}${suffix}`;
				}
				let n = 2;
				while (used.has(registered)) {
					const suffix = `_${n++}`;
					registered = `${registered.slice(0, 64 - suffix.length)}${suffix}`;
				}
				used.add(registered);
				out.push({
					serverId: server.id,
					serverName: server.name,
					name: tool.name,
					registeredName: registered,
					description: tool.description || `MCP tool ${server.name}/${tool.name}`,
					parameters: tool.inputSchema ?? { type: "object", properties: {} },
				});
			}
		}
		return { tools: out, errors };
	}

	async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		const settings = await this.settings.get();
		const server = settings.mcpServers.find((s) => s.id === serverId && s.enabled);
		if (!server) throw new Error(`MCP server "${serverId}" is not configured or disabled`);
		const entry = await this.ensure(server);
		return entry.client.callTool(toolName, args);
	}
}
