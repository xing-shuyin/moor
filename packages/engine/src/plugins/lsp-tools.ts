import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { PluginDef } from "../kernel/types.js";
import { textResult } from "../runtime/tool-registry.js";

/** LSP range position (0-based). */
export interface LspPosition {
	readonly line: number;
	readonly character: number;
}

export interface LspRange {
	readonly start: LspPosition;
	readonly end: LspPosition;
}

export interface LspDiagnostic {
	readonly range: LspRange;
	readonly severity?: number;
	readonly message: string;
	readonly source?: string;
	readonly code?: string | number;
}

interface LocationLike {
	readonly uri?: string;
	readonly targetUri?: string;
	readonly range?: LspRange;
	readonly targetSelectionRange?: LspRange;
}

const SEVERITY_LABEL: Record<number, string> = { 1: "error", 2: "warning", 3: "info", 4: "hint" };

export function formatDiagnostics(relPath: string, diags: readonly LspDiagnostic[], max = 30): string {
	if (diags.length === 0) return `No diagnostics for ${relPath}.`;
	const lines = diags.slice(0, max).map((d) => {
		const sev = SEVERITY_LABEL[d.severity ?? 1] ?? "error";
		const code = d.code !== undefined ? ` ${d.source ?? "ts"}:${d.code}` : d.source ? ` (${d.source})` : "";
		const msg = d.message.replace(/\s+/g, " ").trim();
		return `  [${sev}] ${relPath}:${d.range.start.line + 1}:${d.range.start.character + 1}${code} - ${msg}`;
	});
	const more = diags.length > max ? `\n  ... and ${diags.length - max} more` : "";
	return `${diags.length} diagnostic(s) in ${relPath}:\n${lines.join("\n")}${more}`;
}

export function resolveTsgoCommand(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } | null {
	const lspCmd = env.MOOR_LSP_CMD ?? env.KEEL_LSP_CMD;
	if (lspCmd) {
		const parts = lspCmd.split(/\s+/).filter(Boolean);
		return { command: parts[0]!, args: parts.slice(1) };
	}
	// Find workspace-local or global tsc (TypeScript 7 native binary supports `--lsp --stdio`).
	const candidates = [
		path.join(workspaceRoot, "node_modules", "typescript", "lib", "tsc.js"),
	];
	const exeName = process.platform === "win32" ? "tsc.exe" : "tsc";
	for (const base of [workspaceRoot, process.cwd()]) {
		const scopeDir = path.join(base, "node_modules", "@typescript");
		if (existsSync(scopeDir)) {
			for (const entry of safeReaddir(scopeDir)) {
				const exe = path.join(scopeDir, entry, "lib", exeName);
				if (existsSync(exe)) return { command: exe, args: ["--lsp", "--stdio"] };
			}
		}
	}
	// Classic tsserver.js / typescript.js binary via node (typescript-language-server style not assumed).
	void candidates;
	return null;
}

function safeReaddir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function languageIdFor(filePath: string): string {
	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case ".ts":
		case ".mts":
		case ".cts":
			return "typescript";
		case ".tsx":
			return "typescriptreact";
		case ".js":
		case ".mjs":
		case ".cjs":
			return "javascript";
		case ".jsx":
			return "javascriptreact";
		default:
			return "typescript";
	}
}

interface OpenDoc {
	readonly uri: string;
	version: number;
	content: string;
}

/**
 * Minimal LSP client over stdio (JSON-RPC with Content-Length framing).
 * Handles server->client requests (e.g. client/registerCapability) so the server never blocks.
 */
export class TsLspClient {
	private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private buffer = Buffer.alloc(0);
	private readonly diagnostics = new Map<string, LspDiagnostic[]>();
	private readonly diagVersions = new Map<string, number>();
	private readonly docs = new Map<string, OpenDoc>();
	private initPromise: Promise<void> | null = null;
	private stderrTail = "";

	constructor(
		private readonly rootDir: string,
		private readonly command: { command: string; args: string[] },
	) {}

	start(): Promise<void> {
		if (this.initPromise) return this.initPromise;
		this.initPromise = this.doInitialize().catch((err) => {
			this.initPromise = null;
			throw err;
		});
		return this.initPromise;
	}

	private async doInitialize(): Promise<void> {
		const child = spawn(this.command.command, this.command.args, {
			cwd: this.rootDir,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this.child = child;
		child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
		child.stderr.on("data", (d: Buffer) => {
			this.stderrTail = (this.stderrTail + d.toString("utf8")).slice(-4000);
		});
		child.on("exit", (code) => {
			const err = new Error(`LSP server exited (code=${code}): ${this.stderrTail.slice(-500)}`);
			for (const p of this.pending.values()) p.reject(err);
			this.pending.clear();
			this.initPromise = null;
			this.child = null;
		});

		await this.requestWithTimeout(
			"initialize",
			{
				processId: process.pid,
				rootUri: pathToFileURL(this.rootDir).href,
				capabilities: {
					textDocument: {
						publishDiagnostics: { relatedDocumentSupport: true },
						diagnostic: { dynamicRegistration: true },
						definition: { linkSupport: true },
						references: {},
						synchronization: { dynamicRegistration: true, didSave: false },
					},
					workspace: { workspaceFolders: true, configuration: false },
				},
				workspaceFolders: [{ uri: pathToFileURL(this.rootDir).href, name: path.basename(this.rootDir) }],
			},
			15_000,
		);
		this.notify("initialized", {});
	}

	private onData(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const sep = this.buffer.indexOf("\r\n\r\n");
			if (sep === -1) return;
			const header = this.buffer.subarray(0, sep).toString("ascii");
			const m = /Content-Length:\s*(\d+)/i.exec(header);
			if (!m) {
				this.buffer = this.buffer.subarray(sep + 4);
				continue;
			}
			const len = Number(m[1]);
			if (this.buffer.length < sep + 4 + len) return;
			const body = this.buffer.subarray(sep + 4, sep + 4 + len).toString("utf8");
			this.buffer = this.buffer.subarray(sep + 4 + len);
			try {
				this.handleMessage(JSON.parse(body) as Record<string, unknown>);
			} catch {
				// ignore malformed frames
			}
		}
	}

	private handleMessage(msg: Record<string, unknown>): void {
		// Response to one of our requests
		if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
			const id = Number(msg.id);
			const p = this.pending.get(id);
			if (p) {
				this.pending.delete(id);
				if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
				else p.resolve(msg.result);
			}
			return;
		}
		// Server -> client request: answer politely so the server doesn't stall.
		if (msg.id !== undefined && typeof msg.method === "string") {
			const result =
				msg.method === "workspace/configuration"
					? Array.isArray((msg.params as { items?: unknown[] })?.items)
						? ((msg.params as { items: unknown[] }).items.map(() => ({})))
						: []
					: msg.method === "workspace/workspaceFolders"
						? [{ uri: pathToFileURL(this.rootDir).href, name: path.basename(this.rootDir) }]
						: null;
			this.sendRaw({ jsonrpc: "2.0", id: msg.id, result });
			return;
		}
		if (msg.method === "textDocument/publishDiagnostics") {
			const params = msg.params as { uri: string; version?: number; diagnostics?: LspDiagnostic[] };
			this.diagnostics.set(params.uri, params.diagnostics ?? []);
			this.diagVersions.set(params.uri, params.version ?? 0);
		}
	}

	private sendRaw(obj: Record<string, unknown>): void {
		if (!this.child?.stdin.writable) throw new Error("LSP stdin not writable");
		const json = JSON.stringify(obj);
		this.child.stdin.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`, "utf8");
	}

	private notify(method: string, params: unknown): void {
		this.sendRaw({ jsonrpc: "2.0", method, params });
	}

	private request(method: string, params: unknown): Promise<unknown> {
		return this.requestWithTimeout(method, params, 20_000);
	}

	private requestWithTimeout(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`LSP request ${method} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			try {
				this.sendRaw({ jsonrpc: "2.0", id, method, params });
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	/** Sync latest file content from disk into the LSP overlay and await fresh push diagnostics (best-effort). */
	async syncFile(absPath: string): Promise<void> {
		await this.start();
		const uri = pathToFileURL(absPath).href;
		const fs = await import("node:fs/promises");
		const content = await fs.readFile(absPath, "utf8");
		const existing = this.docs.get(uri);
		if (!existing) {
			const doc: OpenDoc = { uri, version: 1, content };
			this.docs.set(uri, doc);
			this.notify("textDocument/didOpen", {
				textDocument: { uri, languageId: languageIdFor(absPath), version: doc.version, text: content },
			});
		} else if (existing.content !== content) {
			existing.version += 1;
			existing.content = content;
			this.notify("textDocument/didChange", {
				textDocument: { uri, version: existing.version },
				contentChanges: [{ text: content }],
			});
		}
	}

	async getDiagnostics(absPath: string): Promise<LspDiagnostic[]> {
		await this.syncFile(absPath);
		const uri = pathToFileURL(absPath).href;
		// LSP 3.17 pull diagnostics: tsc 7 / tsgo responds via textDocument/diagnostic (~60ms) rather than push.
		try {
			const res = (await this.requestWithTimeout(
				"textDocument/diagnostic",
				{ textDocument: { uri } },
				8_000,
			)) as { items?: LspDiagnostic[] } | null | undefined;
			if (res && Array.isArray(res.items)) return res.items;
		} catch {
			// Server may not support pull diagnostics; fall back to push cache below.
		}
		// Fallback for push-only servers: brief bounded wait for fresh publishDiagnostics.
		const expectedVersion = this.docs.get(uri)?.version ?? 0;
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline) {
			const v = this.diagVersions.get(uri);
			if (v !== undefined && (v === 0 || v >= expectedVersion) && this.diagnostics.has(uri)) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		return this.diagnostics.get(uri) ?? [];
	}

	async definition(absPath: string, line0: number, char0: number): Promise<readonly LocationLike[]> {
		await this.syncFile(absPath);
		// Right after didOpen on a freshly written file the server may not have indexed it yet; give it a brief bounded retry.
		for (let attempt = 0; attempt < 3; attempt++) {
			const res = await this.request("textDocument/definition", {
				textDocument: { uri: pathToFileURL(absPath).href },
				position: { line: line0, character: char0 },
			});
			const locs = !res ? [] : Array.isArray(res) ? (res as LocationLike[]) : [res as LocationLike];
			if (locs.length > 0 || attempt === 2) return locs;
			await new Promise((r) => setTimeout(r, 200));
		}
		return [];
	}

	async references(absPath: string, line0: number, char0: number): Promise<readonly LocationLike[]> {
		await this.syncFile(absPath);
		const res = await this.request("textDocument/references", {
			textDocument: { uri: pathToFileURL(absPath).href },
			position: { line: line0, character: char0 },
			context: { includeDeclaration: true },
		});
		if (!res || !Array.isArray(res)) return [];
		return res as LocationLike[];
	}

	async close(): Promise<void> {
		const child = this.child;
		if (!child) return;
		this.child = null;
		try {
			await this.requestWithTimeout("shutdown", null, 2_000);
		} catch {
			// ignore
		}
		try {
			this.notify("exit", {});
		} catch {
			// ignore
		}
		child.kill();
		this.initPromise = null;
	}
}

export function positionFromLineColumn(text: string, line: number, column?: number): LspPosition {
	const lines = text.split(/\r?\n/);
	const lineIdx = Math.max(0, Math.min(lines.length - 1, Math.floor(line) - 1));
	const targetLine = lines[lineIdx] ?? "";
	const lineStart = text.split(/\r?\n/).slice(0, lineIdx).join("\n").length;
	// Character offset relative to line start (UTF-16 code units, matching LSP default).
	if (column && column > 0) {
		return { line: lineIdx, character: Math.min(column - 1, targetLine.length) };
	}
	const m = targetLine.match(/\S/);
	void lineStart;
	return { line: lineIdx, character: m ? m.index ?? 0 : 0 };
}

export function findSymbolPosition(text: string, symbol: string): LspPosition | null {
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const commentTrimmed = line.replace(/\/\/.*$/, "");
		const col = commentTrimmed.indexOf(symbol);
		if (col !== -1) return { line: i, character: col };
	}
	return null;
}

export interface LspService {
	definition(relPath: string, line?: number, column?: number, symbol?: string): Promise<string>;
	references(relPath: string, line?: number, column?: number, symbol?: string): Promise<string>;
	diagnostics(relPaths?: readonly string[]): Promise<string>;
	diagnosticsForFile(absPath: string): Promise<string>;
	dispose(): Promise<void>;
}

declare module "../kernel/types.js" {
	interface ServiceMap {
		lsp?: LspService;
	}
}

export function createLspToolsPlugin(opts?: { readonly command?: { command: string; args: string[] } | null; readonly client?: TsLspClient }): PluginDef {
	return {
		id: "plugin-lsp-tools",
		description: "LSP semantic navigation and diagnostics tools (go_to_definition, find_references, get_diagnostics)",
		requires: ["tools"],
		apply(ctx) {
			const backend = ctx.tryGet("execBackend");
			const rootDir = backend?.cwd ?? process.cwd();
			const client = opts?.client ?? new TsLspClient(rootDir, opts?.command ?? resolveTsgoCommand(rootDir) ?? { command: "tsc", args: ["--lsp", "--stdio"] });
			let startFailure: string | null = null;

			const formatLocs = async (locs: readonly LocationLike[], label: string): Promise<string> => {
				if (locs.length === 0) return `${label}: no results.`;
				const rows: string[] = [];
				for (const loc of locs.slice(0, 50)) {
					const uri = loc.uri ?? loc.targetUri ?? "";
					let filePath = uri;
					try {
						filePath = fileURLToPath(uri);
					} catch {
						// keep uri if not a file URL
					}
					const rel = path.relative(rootDir, filePath).replace(/\\/g, "/") || filePath;
					const range = loc.targetSelectionRange ?? loc.range;
					if (!range) continue;
					let preview = "";
					try {
						const content = await import("node:fs/promises").then((m) => m.readFile(filePath, "utf8"));
						preview = (content.split(/\r?\n/)[range.start.line] ?? "").trim().slice(0, 160);
					} catch {
						// preview optional
					}
					rows.push(`  ${rel}:${range.start.line + 1}:${range.start.character + 1}${preview ? `  | ${preview}` : ""}`);
				}
				const more = locs.length > 50 ? `\n  ... and ${locs.length - 50} more` : "";
				return `${label} (${locs.length}):\n${rows.join("\n")}${more}`;
			};

			const resolvePos = async (relPath: string, line?: number, column?: number, symbol?: string): Promise<{ abs: string; pos: LspPosition; text: string } | string> => {
				const abs = path.isAbsolute(relPath) ? relPath : path.resolve(rootDir, relPath);
				try {
					const text = await import("node:fs/promises").then((m) => m.readFile(abs, "utf8"));
					if (line !== undefined && line > 0) return { abs, pos: positionFromLineColumn(text, line, column), text };
					if (symbol) {
						const found = findSymbolPosition(text, symbol);
						if (!found) return `Could not find symbol "${symbol}" in ${relPath}; pass line and column explicitly.`;
						return { abs, pos: found, text };
					}
					return `Provide either line (1-based) or symbol for ${relPath}.`;
				} catch (err) {
					return `Cannot read ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
				}
			};

			const service: LspService = {
				async diagnosticsForFile(absPath) {
					if (startFailure) return "";
					try {
						const diags = await client.getDiagnostics(absPath);
						return formatDiagnostics(path.relative(rootDir, absPath).replace(/\\/g, "/"), diags);
					} catch {
						return "";
					}
				},
				async diagnostics(relPaths) {
					try {
						const targets = relPaths && relPaths.length > 0 ? relPaths : [];
						if (targets.length === 0) return "Pass at least one file path (paths) to get_diagnostics.";
						const sections: string[] = [];
						for (const p of targets.slice(0, 10)) {
							const abs = path.isAbsolute(p) ? p : path.resolve(rootDir, p);
							const diags = await client.getDiagnostics(abs);
							sections.push(formatDiagnostics(path.relative(rootDir, abs).replace(/\\/g, "/"), diags));
						}
						return sections.join("\n");
					} catch (err) {
						startFailure = err instanceof Error ? err.message : String(err);
						return `get_diagnostics unavailable: ${startFailure}. Run tsc/eslint via bash instead.`;
					}
				},
				async definition(relPath, line, column, symbol) {
					try {
						const r = await resolvePos(relPath, line, column, symbol);
						if (typeof r === "string") return r;
						const locs = await client.definition(r.abs, r.pos.line, r.pos.character);
						return formatLocs(locs, `Definition from ${relPath}`);
					} catch (err) {
						return `go_to_definition failed: ${err instanceof Error ? err.message : String(err)}`;
					}
				},
				async references(relPath, line, column, symbol) {
					try {
						const r = await resolvePos(relPath, line, column, symbol);
						if (typeof r === "string") return r;
						const locs = await client.references(r.abs, r.pos.line, r.pos.character);
						return formatLocs(locs, `References for ${relPath}`);
					} catch (err) {
						return `find_references failed: ${err instanceof Error ? err.message : String(err)}`;
					}
				},
				async dispose() {
					await client.close();
				},
			};

			ctx.provide("lsp", service);
			ctx.effect(() => void service.dispose());
			const tools = ctx.get("tools");

			ctx.effect(
				tools.register({
					name: "go_to_definition",
					namespace: "core",
					capabilities: ["fs:read"],
					description:
						"Go to the definition of a symbol using the language server (LSP). Prefer over grep for cross-file jumps and re-exports. Provide path + line (1-based, optional column) or path + symbol.",
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							line: { type: "number" },
							column: { type: "number" },
							symbol: { type: "string" },
						},
						required: ["path"],
						additionalProperties: false,
					},
					async execute(args) {
						return textResult(
							await service.definition(
								String(args.path),
								typeof args.line === "number" ? args.line : undefined,
								typeof args.column === "number" ? args.column : undefined,
								typeof args.symbol === "string" ? args.symbol : undefined,
							),
						);
					},
				}),
			);
			ctx.effect(
				tools.register({
					name: "find_references",
					namespace: "core",
					capabilities: ["fs:read"],
					description:
						"Find semantic references to a symbol using the language server (LSP), avoiding same-name false positives. Provide path + line (optional column) or path + symbol.",
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							line: { type: "number" },
							column: { type: "number" },
							symbol: { type: "string" },
						},
						required: ["path"],
						additionalProperties: false,
					},
					async execute(args) {
						return textResult(
							await service.references(
								String(args.path),
								typeof args.line === "number" ? args.line : undefined,
								typeof args.column === "number" ? args.column : undefined,
								typeof args.symbol === "string" ? args.symbol : undefined,
							),
						);
					},
				}),
			);
			ctx.effect(
				tools.register({
					name: "get_diagnostics",
					namespace: "core",
					capabilities: ["fs:read"],
					description:
						"Get compiler/LSP diagnostics (type errors, lint issues) for one or more files (paths). Use after edits if diagnostics were not already attached.",
					parameters: {
						type: "object",
						properties: {
							paths: { type: "array", items: { type: "string" } },
						},
						required: ["paths"],
						additionalProperties: false,
					},
					async execute(args) {
						const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
						return textResult(await service.diagnostics(paths));
					},
				}),
			);
		},
	};
}
