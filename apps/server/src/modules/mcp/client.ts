import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import type { McpServerRecord, McpToolInfo } from "@app/protocol";
import { execEnv } from "../../infra/exec-env.js";

export interface McpToolCallResult {
	text: string;
	isError: boolean;
}

export interface McpClient {
	connectAndListTools(): Promise<McpToolInfo[]>;
	callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
	close(): void;
}

/** Split a shell-like argument line into argv segments (supports single/double quotes and backslash escapes). */
export function splitArgs(line: string | undefined): string[] {
	if (!line || !line.trim()) return [];
	const out: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let has = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else if (ch === "\\" && quote === '"' && i + 1 < line.length && (line[i + 1] === '"' || line[i + 1] === "\\")) {
				current += line[++i];
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			has = true;
		} else if (/\s/.test(ch)) {
			if (has || current.length > 0) {
				out.push(current);
				current = "";
				has = false;
			}
		} else {
			current += ch;
		}
	}
	if (has || current.length > 0) out.push(current);
	return out;
}

/** Parse `KEY=VALUE` lines into an env object (blank lines and `#` comments ignored). */
export function parseEnvLines(text: string | undefined): Record<string, string> {
	const env: Record<string, string> = {};
	if (!text) return env;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
	}
	return env;
}

function quoteWinArg(value: string): string {
	if (value.length > 0 && /^[A-Za-z0-9_./:\\@%+=,-]+$/.test(value)) return value;
	return `"${value.replace(/"/g, '\\"')}"`;
}

function normalizeTools(raw: unknown): McpToolInfo[] {
	const list = Array.isArray((raw as { tools?: unknown })?.tools) ? ((raw as { tools: unknown[] }).tools ?? []) : [];
	const tools: McpToolInfo[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const name = typeof rec.name === "string" ? rec.name.trim() : "";
		if (!name) continue;
		const schema =
			rec.inputSchema && typeof rec.inputSchema === "object" && !Array.isArray(rec.inputSchema)
				? (rec.inputSchema as Record<string, unknown>)
				: { type: "object", properties: {} };
		tools.push({
			name,
			description: typeof rec.description === "string" ? rec.description : "",
			inputSchema: schema,
		});
	}
	return tools;
}

function flattenToolResult(result: unknown): McpToolCallResult {
	const rec = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
	const content = Array.isArray(rec.content) ? (rec.content as unknown[]) : [];
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		else if (b.type === "image") parts.push("[image output]");
		else if (b.type === "resource" && b.resource && typeof b.resource === "object" && typeof (b.resource as any).text === "string") {
			parts.push(String((b.resource as any).text));
		} else parts.push(JSON.stringify(block));
	}
	let text = parts.join("\n");
	if (!text && rec.structuredContent !== undefined) text = JSON.stringify(rec.structuredContent, null, 2);
	if (!text && typeof rec.toolResult === "string") text = rec.toolResult;
	return { text: text || "(no output)", isError: Boolean(rec.isError) };
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

/** MCP client over stdio (newline-delimited JSON-RPC 2.0) or Streamable HTTP. */
export class JsonRpcMcpClient implements McpClient {
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private closed = false;
	private buffer = "";
	private sessionId: string | null = null;
	private proc: ChildProcessWithoutNullStreams | null = null;

	constructor(private readonly record: McpServerRecord) {}

	private async start(): Promise<void> {
		if (this.record.transport === "http") {
			await this.requestHttp("initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "app", version: "0.1.0" },
			});
			await this.notifyHttp("notifications/initialized", {});
			return;
		}

		const command = (this.record.command ?? "").trim();
		if (!command) throw new Error("MCP stdio server is missing a command");
		const args = splitArgs(this.record.args);
		const env: NodeJS.ProcessEnv = execEnv({ overrides: parseEnvLines(this.record.env) });
		if (process.platform === "win32") {
			// Direct .exe launches work with paths containing spaces (e.g. "C:/Program Files/nodejs/node.exe").
			// Bare names (npx, uvx, node) and .cmd/.bat shims need cmd.exe; wrap the whole line in quotes for /s /c.
			const directExe = /\.exe$/i.test(command) || (/[\\/]/.test(command) && existsSync(command) && !/\.(cmd|bat)$/i.test(command));
			if (directExe) {
				this.proc = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
			} else {
				const line = [quoteWinArg(command), ...args.map(quoteWinArg)].join(" ");
				this.proc = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
					env,
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
				});
			}
		} else {
			this.proc = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		}
		this.proc.stdout.setEncoding("utf8");
		this.proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
		this.proc.stderr.on("data", () => {});
		this.proc.on("error", (error) => this.failAll(new Error(`MCP process error: ${error.message}`)));
		this.proc.on("exit", (code, signal) => {
			if (!this.closed) this.failAll(new Error(`MCP server exited (code ${code ?? "?"}, signal ${signal ?? "-"})`));
		});
		await this.requestStdio("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "app", version: "0.1.0" },
		});
		this.writeStdio({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
	}

	private onStdout(chunk: string): void {
		this.buffer += chunk;
		let index: number;
		while ((index = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, index).replace(/\r$/, "").trim();
			this.buffer = this.buffer.slice(index + 1);
			if (!line) continue;
			let msg: any;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			this.handleIncoming(msg);
		}
	}

	private handleIncoming(msg: any): void {
		if (!msg || typeof msg !== "object") return;
		const id = msg.id;
		if (typeof id !== "number") return; // notifications / server requests are ignored
		const pending = this.pending.get(id);
		if (!pending) return;
		this.pending.delete(id);
		clearTimeout(pending.timer);
		if (msg.error) pending.reject(new Error(typeof msg.error === "string" ? msg.error : msg.error.message || JSON.stringify(msg.error)));
		else pending.resolve(msg.result);
	}

	private writeStdio(payload: unknown): void {
		if (!this.proc || this.closed || !this.proc.stdin.writable) throw new Error("MCP stdio transport is closed");
		this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private requestStdio(method: string, params: unknown, timeoutMs = 20_000): Promise<any> {
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
			try {
				this.writeStdio({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private async postHttp(payload: unknown, timeoutMs: number): Promise<any> {
		const url = (this.record.url ?? "").trim();
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		};
		if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
		const res = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(timeoutMs),
		});
		const sid = res.headers.get("mcp-session-id");
		if (sid) this.sessionId = sid;
		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 300) || res.statusText}`);
		}
		if (res.status === 202 || res.status === 204) return null;
		const text = await res.text();
		if (!text.trim()) return null;
		const contentType = res.headers.get("content-type") ?? "";
		if (contentType.includes("text/event-stream")) {
			for (const line of text.split(/\r?\n/)) {
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (!data || data === "[DONE]") continue;
				try {
					const msg = JSON.parse(data);
					if (msg && msg.id === (payload as { id?: unknown }).id) return msg;
				} catch {}
			}
			return null;
		}
		return JSON.parse(text);
	}

	private async requestHttp(method: string, params: unknown, timeoutMs = 20_000): Promise<any> {
		const id = this.nextId++;
		const msg = await this.postHttp({ jsonrpc: "2.0", id, method, params }, timeoutMs);
		if (!msg) throw new Error(`MCP HTTP server returned no response for "${method}"`);
		if (msg.error) throw new Error(typeof msg.error === "string" ? msg.error : msg.error.message || JSON.stringify(msg.error));
		return msg.result;
	}

	private async notifyHttp(method: string, params: unknown): Promise<void> {
		try {
			await this.postHttp({ jsonrpc: "2.0", method, params }, 10_000);
		} catch {
			// Notifications are best-effort.
		}
	}

	private request(method: string, params: unknown, timeoutMs = 20_000): Promise<any> {
		return this.record.transport === "http" ? this.requestHttp(method, params, timeoutMs) : this.requestStdio(method, params, timeoutMs);
	}

	async connectAndListTools(): Promise<McpToolInfo[]> {
		await this.start();
		const result = await this.request("tools/list", {}, 20_000);
		return normalizeTools(result);
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
		const result = await this.request("tools/call", { name, arguments: args }, 120_000);
		return flattenToolResult(result);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.failAll(new Error("MCP connection closed"));
		try {
			this.proc?.stdin.end();
		} catch {}
		try {
			this.proc?.kill();
		} catch {}
		this.proc = null;
	}

	private failAll(error: Error): void {
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
			this.pending.delete(id);
		}
	}
}

export function createMcpClient(record: McpServerRecord): McpClient {
	return new JsonRpcMcpClient(record);
}
