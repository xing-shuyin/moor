import { createHash } from "node:crypto";
import path from "node:path";
import type { PluginDef } from "../kernel/types.js";
import { textResult } from "../runtime/tool-registry.js";

export interface CheckpointFile {
	readonly relPath: string;
	/** null means the file did not exist at snapshot time (rollback deletes it). */
	readonly beforeContent: string | null;
	readonly sha1: string | null;
	/** Expected file content right after the agent's last recorded edit/write (used for external-change detection). */
	lastKnownContent: string | null;
}

export interface CheckpointInfo {
	readonly id: number;
	readonly tag: string;
	readonly createdAt: number;
	readonly files: CheckpointFile[];
}

export interface CheckpointService {
	readonly latest: () => CheckpointInfo | null;
	readonly snapshot: (paths: readonly string[], tag: string, sessionId?: string) => Promise<CheckpointInfo | null>;
	readonly list: () => readonly CheckpointInfo[];
	readonly rollback: (id: number, opts?: { force?: boolean }) => Promise<string>;
}

declare module "../kernel/types.js" {
	interface ServiceMap {
		checkpoints?: CheckpointService;
	}
}

/** Per-session (and per-plugin-instance) lookup so parallel sessions never clobber each other's checkpoint refs. */
const indexBySession = new Map<string, Map<string, { id: number; hash: string }>>();

export function getCheckpointRefForSession(sessionId: string | undefined, relPath: string): { id: number; hash: string } | undefined {
	if (!sessionId) return undefined;
	return indexBySession.get(sessionId)?.get(relPath.replace(/\\/g, "/").replace(/^\.\//, ""));
}

function shortHash(s: string): string {
	return createHash("sha1").update(s).digest("hex").slice(0, 8);
}

function normalizeRel(p: string): string {
	return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Session-scoped file snapshots before edits, model self-rollback with external-change protection,
 * and per-session checkpoint-tagged microcompact placeholders.
 */
export function createCheckpointPlugin(opts: { readonly keep?: number } = {}): PluginDef {
	const maxKeep = opts.keep ?? 40;
	return {
		id: "plugin-checkpoint",
		description: "Shadow file snapshots before edits, safe rollback, and checkpoint-tagged microcompact placeholders",
		requires: ["tools", "execBackend"],
		apply(ctx) {
			const tools = ctx.get("tools");
			const backend = ctx.get("execBackend");
			const rootDir = backend.cwd;
			const list: CheckpointInfo[] = [];
			let nextId = 1;
			// Track the latest content written by the agent per relative file across ALL checkpoints,
			// so rolling back to an older checkpoint after several sequential agent edits isn't misread as an external change.
			const lastAgentContent = new Map<string, string | null>();

			const resolveAbs = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(rootDir, p));
			const toRel = (abs: string): string => normalizeRel(path.relative(rootDir, abs) || abs);

			const recordIndex = (sessionId: string, cp: CheckpointInfo) => {
				let map = indexBySession.get(sessionId);
				if (!map) {
					map = new Map();
					indexBySession.set(sessionId, map);
				}
				for (const f of cp.files) {
					map.set(f.relPath, { id: cp.id, hash: f.sha1 ?? "new" });
				}
			};

			const service: CheckpointService = {
				latest: () => list[list.length - 1] ?? null,
				async snapshot(paths, tag, sessionId = "default") {
					if (paths.length === 0) return null;
					const files: CheckpointFile[] = [];
					for (const p of paths.slice(0, 30)) {
						const abs = resolveAbs(p);
						const rel = toRel(abs);
						let content: string | null = null;
						try {
							content = await backend.readFile(abs);
						} catch {
							content = null;
						}
						files.push({
							relPath: rel,
							beforeContent: content,
							sha1: content === null ? null : shortHash(content),
							lastKnownContent: content,
						});
					}
					const cp: CheckpointInfo = { id: nextId++, tag, createdAt: Date.now(), files };
					list.push(cp);
					while (list.length > maxKeep) list.shift();
					recordIndex(sessionId, cp);
					return cp;
				},
				list: () => list,
				async rollback(id, opts) {
					const target = list.find((c) => c.id === id);
					if (!target) return `Checkpoint #${id} not found. Use checkpoint (action: "list") to see valid IDs.`;
					const lines: string[] = [];
					const skipped: string[] = [];
					for (const f of target.files) {
						const abs = resolveAbs(f.relPath);
						try {
							let current: string | null = null;
							try {
								current = await backend.readFile(abs);
							} catch {
								current = null;
							}
							const knownLast = lastAgentContent.has(f.relPath) ? lastAgentContent.get(f.relPath)! : f.lastKnownContent;
							const externallyModified = current !== knownLast && current !== f.beforeContent;
							if (externallyModified && !opts?.force) {
								skipped.push(f.relPath);
								continue;
							}
							if (f.beforeContent === null) {
								if (current !== null) {
									const rmCmd =
										process.platform === "win32"
											? `node -e "require('fs').rmSync(${JSON.stringify(f.relPath)},{force:true})"`
											: `rm -f -- ${JSON.stringify(f.relPath)}`;
									await backend.exec(rmCmd, { cwd: rootDir });
								}
								lines.push(`  removed ${f.relPath} (created after checkpoint)`);
							} else {
								await backend.writeFile(abs, f.beforeContent);
								lines.push(`  restored ${f.relPath} (sha1:${f.sha1})`);
							}
							lastAgentContent.set(f.relPath, f.beforeContent);
						} catch (err) {
							lines.push(`  failed to restore ${f.relPath}: ${err instanceof Error ? err.message : String(err)}`);
						}
					}
					if (skipped.length === 0) {
						// Drop snapshots newer than the rollback target so subsequent rollbacks are monotonic.
						for (let i = list.length - 1; i >= 0; i--) {
							if (list[i]!.id > id) list.splice(i, 1);
						}
					}
					const conflictNote =
						skipped.length > 0
							? `\n\nSkipped ${skipped.length} file(s) modified outside the agent after the checkpoint (re-run with force=true only if you really want to overwrite them):\n${skipped.map((p) => `  ! ${p}`).join("\n")}`
							: "";
					return `Rollback to Checkpoint #${target.id} (${target.tag}):\n${lines.length ? lines.join("\n") : "  (no files changed)"}${conflictNote}`;
				},
			};

			ctx.provide("checkpoints", service);

			// Capture pre-edit snapshots before every edit/write; snapshot middleware is registered after approval
			// in the session toolset chain, so denied edits never reach here. Update lastKnownContent after success.
			ctx.effect(
				tools.use(async (call, next) => {
					if (call.tool.name !== "edit" && call.tool.name !== "write") return next();
					const p = typeof call.args.path === "string" ? call.args.path : null;
					if (!p) return next();
					let cp: CheckpointInfo | null = null;
					try {
						cp = await service.snapshot([p], `${call.tool.name} ${normalizeRel(p)}`, call.sessionId);
					} catch {
						cp = null;
					}
					const result = await next();
					if (!result.isError && cp && cp.files[0]) {
						try {
							const after = await backend.readFile(resolveAbs(p));
							cp.files[0].lastKnownContent = after;
							lastAgentContent.set(toRel(resolveAbs(p)), after);
							// Refresh hash in session index to reflect post-edit fingerprint if desired (keep pre-edit sha for label stability).
						} catch {
							cp.files[0].lastKnownContent = null;
						}
					}
					return result;
				}),
			);

			ctx.effect(
				tools.register({
					name: "checkpoint",
					namespace: "core",
					description:
						"Inspect or restore file checkpoints. Automatic snapshots are taken before every edit/write. Use action='rollback' with checkpointId when edits break tests/builds to revert cleanly; external edits made after the snapshot are protected from overwriting.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["list", "create", "rollback"] },
							checkpointId: { type: "number" },
							label: { type: "string" },
							force: { type: "boolean", description: "Overwrite files even if they were modified externally after the checkpoint." },
						},
						required: ["action"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const action = String(args.action);
						if (action === "list") {
							if (list.length === 0) return textResult("No checkpoints yet. Snapshots are created automatically before each edit/write.");
							const rows = list.map((c) => `  #${c.id} [${new Date(c.createdAt).toISOString()}] ${c.tag} (${c.files.map((f) => f.relPath).join(", ")})`);
							return textResult(`Checkpoints (${list.length}):\n${rows.join("\n")}`);
						}
						if (action === "create") {
							const label = typeof args.label === "string" ? args.label : "manual";
							const cp = await service.snapshot([], label, execCtx.sessionId);
							return textResult(cp ? `Created Checkpoint #${cp.id}.` : "Pass paths via edit/write first to create automatic snapshots; manual snapshot requires edited paths.");
						}
						if (action === "rollback") {
							if (typeof args.checkpointId !== "number") return textResult("checkpointId (number) is required for rollback.", true);
							return textResult(await service.rollback(args.checkpointId, { force: args.force === true }));
						}
						return textResult(`Unknown checkpoint action: ${action}`, true);
					},
				}),
			);
		},
	};
}
