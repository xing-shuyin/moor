/**
 * 服务端集成测试宿主（仅在 *.itest.ts 中使用，生产代码禁止引用）：
 * - 进程内启动完整真实后端（SQLite + 引擎 + HTTP + WS + 工具注册），通过依赖注入 FakeMagpieService
 * - 自动 mkdtemp 临时 dataDir / workspaceDir，测试结束先 close 释放句柄再删目录
 * - 回合完成等待走真实 WebSocket 订阅事件（turn_end / message），而不是盲猜轮询状态
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach } from "vitest";
import type { InteractionView, StartTurnInput } from "@app/protocol";
import { startApp, type AppHandle } from "../src/start-app.js";
import { startFakeGateway, type FakeGateway, type FakeGatewayOptions, type ReplySource } from "./fake-gateway.js";
import { FakeMagpieService } from "./fake-magpie.js";

export interface TranscriptItem {
	id?: string;
	seq?: number;
	type?: string;
	role?: string;
	kind?: string;
	message?: {
		role?: string;
		content?: Array<{ type: string; text?: string; thinking?: string; name?: string; args?: unknown; content?: unknown; isError?: boolean; callId?: string }> | string;
		stopReason?: string;
		errorMessage?: string;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

export interface TestEnv {
	readonly app: AppHandle;
	readonly fake: FakeGateway;
	readonly rootDir: string;
	readonly dataDir: string;
	readonly workspaceDir: string;
	readonly workspaceId: string;
	readonly baseUrl: string;
	readonly modelId: string;
	/** 当前该会话最近一次回合结束的终态信息（来自 WS turn_end 或流结束） */
	lastTurnEnd(conversationId: string): { reason?: string; error?: string } | undefined;
	api<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T>;
	createConversation(opts?: { model?: string | null; permission?: "full" | "workspace" | "readonly"; workspaceId?: string }): Promise<{ id: string }>;
	sendTurn(conversationId: string, text: string, opts?: Partial<StartTurnInput>): Promise<unknown>;
	runTurn(conversationId: string, text: string, opts?: Partial<StartTurnInput>, timeoutMs?: number): Promise<Array<TranscriptItem>>;
	waitForIdle(conversationId: string, timeoutMs?: number): Promise<void>;
	pendingInteraction(conversationId: string): Promise<InteractionView | null>;
	waitForInteraction(conversationId: string, kind?: "approval" | "question", timeoutMs?: number): Promise<InteractionView>;
	respondInteraction(id: string, body: { approve?: boolean; answers?: Record<string, string | string[]>; cancel?: boolean }): Promise<void>;
	getEntries(conversationId: string): Promise<Array<TranscriptItem>>;
}

export interface CreateTestEnvOptions {
	gateway?: FakeGatewayOptions;
	scripts?: Array<{ reply: ReplySource; match?: RegExp; before?: Promise<unknown>; repeat?: boolean }>;
}

const activeEnvs: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of activeEnvs.splice(0).reverse()) await dispose();
});

export async function createTestEnv(options: CreateTestEnvOptions = {}): Promise<TestEnv> {
	const fake = await startFakeGateway(options.gateway);
	for (const s of options.scripts ?? []) fake.enqueue(s.reply, { match: s.match, before: s.before, repeat: s.repeat });

	const rootDir = await mkdtemp(join(tmpdir(), "app-itest-"));
	const dataDir = join(rootDir, "data");
	const workspaceDir = join(rootDir, "workspace");
	await mkdir(dataDir, { recursive: true });
	await mkdir(workspaceDir, { recursive: true });

	const app = await startApp({
		port: 0,
		host: "127.0.0.1",
		dataDir,
		magpie: new FakeMagpieService(fake),
		autostartExternal: false,
		acquireLock: false,
	});

	const baseUrl = app.baseUrl;
	// 真实 WS 客户端：订阅整个连接流，按 conversationId 过滤终态事件，消除轮询 running 的竞态
	const wsUrl = baseUrl.replace(/^http:/, "ws:") + "/ws";
	const ws = new WebSocket(wsUrl);
	const wsOpened = new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve());
		ws.once("error", reject);
	});
	await wsOpened;
	const turnEndedMap = new Map<string, { reason?: string; error?: string }>();
	const turnEndCountMap = new Map<string, number>();
	ws.on("message", (raw) => {
		try {
			const frame = JSON.parse(String(raw)) as { type?: string; conversationId?: string; aborted?: boolean; error?: string };
			if (!frame.conversationId) return;
			if (frame.type === "turn_end") {
				turnEndCountMap.set(frame.conversationId, (turnEndCountMap.get(frame.conversationId) ?? 0) + 1);
				turnEndedMap.set(frame.conversationId, {
					reason: frame.aborted ? "aborted" : "stop",
					...(frame.error ? { error: frame.error } : {}),
				});
			}
		} catch {
			// 忽略心跳/非 JSON 帧
		}
	});

	activeEnvs.push(async () => {
		try { ws.close(); } catch {}
		await app.close();
		await fake.close();
		await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	const api = async <T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> => {
		const { json, ...rest } = init ?? {};
		const res = await fetch(`${baseUrl}${path}`, {
			...rest,
			headers: { "content-type": "application/json", ...(rest.headers as Record<string, string> | undefined) },
			body: json !== undefined ? JSON.stringify(json) : rest.body,
		});
		if (!res.ok) throw new Error(`${rest.method ?? "GET"} ${path} failed (${res.status}): ${await res.text()}`);
		return (await res.json()) as T;
	};

	const workspace = await api<{ id: string }>("/api/workspaces", {
		method: "POST",
		json: { path: workspaceDir, name: "itest" },
	});
	const defaultModel = fake.models[0]!.id;

	// 记录每次 sendTurn 发起时该会话已累计收到的 turn_end 数量，下一次 waitForIdle 等待计数 +1。
	// 单调递增计数器不受乱序/重复/迟到的旧 turn_end 影响，杜绝「误读上一轮结束事件」竞态。
	const targetTurnCounts = new Map<string, number>();

	const sendTurn = async (conversationId: string, text: string, opts?: Partial<StartTurnInput>) => {
		targetTurnCounts.set(conversationId, (turnEndCountMap.get(conversationId) ?? 0) + 1);
		return api(`/api/conversations/${conversationId}/turns`, {
			method: "POST",
			json: { text, model: defaultModel, ...opts } satisfies StartTurnInput,
		});
	};

	const waitForIdle = async (conversationId: string, timeoutMs = 15_000): Promise<void> => {
		const target = targetTurnCounts.get(conversationId) ?? ((turnEndCountMap.get(conversationId) ?? 0) + 1);
		try {
			await waitFor(async () => {
				if ((turnEndCountMap.get(conversationId) ?? 0) < target) return null;
				return true;
			}, timeoutMs, `turn_end #${target} for conversation ${conversationId}`);
		} catch (err) {
			// 超时时附带假网关最近收到的请求诊断，方便快速定位剧本漏配/未触发工具
			const recent = fake.requests.slice(-2).map((r) => r.lastUserText.slice(0, 120));
			throw new Error(`${(err as Error).message}. Recent model prompts: ${JSON.stringify(recent)}`);
		}
		const ended = turnEndedMap.get(conversationId);
		if (ended?.error) throw new Error(`turn ended with error: ${ended.error}`);
	};

	const getEntries = async (conversationId: string): Promise<Array<TranscriptItem>> => {
		const data = await api<{ entries: Array<TranscriptItem> }>(`/api/conversations/${conversationId}/entries?limit=500`);
		return data.entries;
	};

	return {
		app,
		fake,
		rootDir,
		dataDir,
		workspaceDir,
		workspaceId: workspace.id,
		baseUrl,
		modelId: defaultModel,
		lastTurnEnd: (id) => turnEndedMap.get(id),
		api,
		async createConversation(opts) {
			const conv = await api<{ id: string }>("/api/conversations", {
				method: "POST",
				json: {
					workspaceId: opts?.workspaceId ?? workspace.id,
					model: opts?.model ?? defaultModel,
					permission: opts?.permission ?? "workspace",
					title: "itest",
				},
			});
			// 订阅 WS 以便接收 turn_start / turn_end；用 ping/pong 往返确认 subscribe 已被服务端处理
			ws.send(JSON.stringify({ type: "subscribe", conversationId: conv.id }));
			await new Promise<void>((resolvePong) => {
				const timer = setTimeout(() => resolvePong(), 200);
				ws.once("pong", () => { clearTimeout(timer); resolvePong(); });
				ws.ping();
			});
			return conv;
		},
		sendTurn,
		waitForIdle,
		getEntries,
		async runTurn(conversationId, text, opts, timeoutMs = 20_000) {
			// 先记录当前最大 seq：只返回本轮新增的转录增量，防止误把上一轮助手回复当作本轮结果断言通过
			const before = await getEntries(conversationId);
			const maxSeqBefore = before.reduce((m, e) => Math.max(m, typeof e.seq === "number" ? e.seq : 0), 0);
			await sendTurn(conversationId, text, opts);
			await waitForIdle(conversationId, timeoutMs);
			const all = await getEntries(conversationId);
			return all.filter((e) => typeof e.seq !== "number" || e.seq > maxSeqBefore);
		},
		async pendingInteraction(conversationId) {
			return api<InteractionView | null>(`/api/conversations/${conversationId}/pending-interaction`);
		},
		async waitForInteraction(conversationId, kind, timeoutMs = 10_000) {
			return waitFor(async () => {
				const item = await api<InteractionView | null>(`/api/conversations/${conversationId}/pending-interaction`);
				if (!item) return null;
				if (kind && item.kind !== kind) return null;
				return item;
			}, timeoutMs, `pending ${kind ?? ""} interaction for ${conversationId}`);
		},
		async respondInteraction(id, body) {
			await api(`/api/interactions/${id}/respond`, { method: "POST", json: body });
		},
	};
}

export async function waitFor<T>(check: () => Promise<T | null | false>, timeoutMs = 10_000, label = "condition"): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value !== null && value !== false) return value;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
		await new Promise((r) => setTimeout(r, 25));
	}
}
