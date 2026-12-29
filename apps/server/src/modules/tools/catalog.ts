import {
	PluginHost,
	createApprovalPlugin,
	isReadOnlyTool,
	textResult,
	type ExecutionBackend,
} from "@app/engine";
import { DEFAULT_CONTEXT_STRATEGY } from "../prompts/index.js";
import { buildSessionToolset, type SessionHostToolOptions, type SessionToolsetHooks } from "./session-toolset.js";

export interface BuiltinToolMeta {
	name: string;
	namespace: string;
	description: string;
	parameters: Record<string, unknown>;
	capabilities: string[];
	readOnly: boolean;
	exposure: "direct" | "model-only" | "deferred" | "codemode" | "hidden";
	promptGuideline?: string;
}

const BUILTIN_ORDER = [
	"read",
	"write",
	"edit",
	"ls",
	"grep",
	"find",
	"bash",
	"question",
	"spawn_subagent",
	"cancel_subagent",
	"list_subagents",
	"wait_subagent",
	"list_models",
	"tool_search",
	"compact_context",
	"codemode",
	"list_conversations",
	"read_conversation",
	"send_to_conversation",
	"reply_to_conversation",
	"start_conversation",
	"claim_files",
	"skill",
	"todo_write",
	"bg_task",
	"fetch",
	"memory",
	"schedule_task",
];

/** Never called: the catalog only inspects registered tool definitions, it does not execute them. */
const stubBackend: ExecutionBackend = {
	kind: "local",
	cwd: "/",
	async readFile() {
		throw new Error("tool catalog stub: readFile is not available");
	},
	async writeFile() {
		throw new Error("tool catalog stub: writeFile is not available");
	},
	async listDir() {
		return [];
	},
	async exec() {
		return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
	},
};

const unavailable = async () => textResult("tool catalog stub: tools are not executable here", true);

let cached: Promise<BuiltinToolMeta[]> | null = null;

/**
 * Built-in tools exactly as the chat runtime registers them (same session toolset assembly),
 * so Settings → 工具管理 can never drift from what the model actually receives.
 */
export function listBuiltinTools(): Promise<BuiltinToolMeta[]> {
	if (!cached) {
		cached = buildBuiltinTools().catch((error) => {
			cached = null;
			throw error;
		});
	}
	return cached;
}

async function buildBuiltinTools(): Promise<BuiltinToolMeta[]> {
	const hooks: SessionToolsetHooks = {
		promoteTools: () => {},
		getPolicy: () => ({}),
		requestCompaction: async () => ({ ok: false, reason: "tool catalog stub: tools are not executable here" }),
	};
	const hostTools: SessionHostToolOptions = {
		ask: { ask: async () => ({ answers: {}, cancelled: true, reason: "tool catalog stub: questions are not delivered here" }) },
		skill: { list: async () => [], read: async () => null },
		modelList: { list: async () => ({ models: [] }) },
		fetch: { fetch: unavailable },
		todo: { apply: unavailable },
		bgTask: { start: unavailable, list: unavailable, output: unavailable, stop: unavailable },
		memory: { run: unavailable },
		schedule: { manage: unavailable },
		subagents: { spawn: unavailable, cancel: unavailable, list: unavailable, wait: unavailable },
		links: { list: unavailable, read: unavailable, send: unavailable, start: unavailable },
		claimFiles: { claim: unavailable },
	};
	const host = new PluginHost(
		buildSessionToolset({
			backend: stubBackend,
			promptSections: [],
			context: DEFAULT_CONTEXT_STRATEGY,
			disabledTools: [],
			approval: createApprovalPlugin({ decide: async (): Promise<"allow"> => "allow" }),
			deferred: { onDemand: [], reveal: [], deferred: new Set(), searchable: [] },
			hooks,
			hostTools,
		}),
	);
	await host.start();
	try {
		const registry = host.get("tools");
		const rank = (name: string) => {
			const index = BUILTIN_ORDER.indexOf(name);
			return index < 0 ? BUILTIN_ORDER.length : index;
		};
		return [...registry.listAll()]
			.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
			.map((def) => ({
				name: def.name,
				namespace: def.namespace ?? "core",
				description: def.description,
				parameters: def.parameters,
				capabilities: [...(def.capabilities ?? [])],
				readOnly: isReadOnlyTool(def),
				exposure: def.defaultExposure ?? "direct",
				...(def.promptGuideline ? { promptGuideline: def.promptGuideline } : {}),
			}));
	} finally {
		await host.dispose().catch(() => {});
	}
}
