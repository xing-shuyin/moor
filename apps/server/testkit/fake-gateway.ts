/**
 * 协议级假模型网关（OpenAI 兼容 + magpie 探活接口），供测试在无真实 magpie / 模型凭证下驱动全链路。
 *
 * 覆盖：
 * - GET /api/hello          → magpie 探活握手
 * - GET /v1/models          → 可配置模型列表（contextWindow / reasoning / 多模态输入）
 * - POST /v1/chat/completions → SSE 文本/思考/tool_calls 流、HTTP 错误、中途断流、挂起门（before）
 *
 * 生产代码禁止 import 本模块。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { MagpieModel } from "@app/protocol";

export interface FakeToolCallSpec {
	id?: string;
	name: string;
	arguments?: unknown;
}

export type FakeReply =
	| { type: "text"; text: string; thinking?: string; chunkSize?: number; chunkDelayMs?: number }
	| { type: "tool_calls"; calls: FakeToolCallSpec[]; content?: string; chunkDelayMs?: number }
	| { type: "error"; status?: number; message: string }
	| { type: "mid_stream_abort"; text?: string }
	| { type: "empty" };

export type ReplySource = FakeReply | ((req: RecordedModelRequest) => FakeReply | Promise<FakeReply>);

export interface FakeRule {
	/** 匹配最后一条 user 消息或整段序列化 prompt；不传则按 FIFO 顺序消费 */
	match?: RegExp;
	reply: ReplySource;
	/** 挂起门：响应前先等待该 Promise（用于稳定复现生成中打断/排队等状态，无需 sleep） */
	before?: Promise<unknown>;
	/** 消费一次后移除（默认 false，按 match 命中的规则默认只消费一次，避免多轮循环误命中） */
	repeat?: boolean;
}

export interface RecordedModelRequest {
	index: number;
	at: number;
	model: string;
	stream: boolean;
	body: Record<string, unknown> & { messages?: Array<{ role: string; content: unknown }> };
	headers: Record<string, string | string[] | undefined>;
	lastUserText: string;
}

export interface FakeGatewayOptions {
	models?: Array<Partial<MagpieModel> & { id: string }>;
	/**
	 * 所有规则都未命中时的兜底策略：
	 * - "error"（默认）：返回 500 UNMATCHED_SCRIPT，严格暴露漏配剧本
	 * - "echo"：回显最后一条 user 消息（适合不关注具体回复的 UI 测试）
	 * - ReplySource：自定义兜底响应（如固定回复，适合后台记忆提取等附带模型调用并存的环境）
	 */
	fallback?: "error" | "echo" | ReplySource;
}

const DEFAULT_MODELS: Array<Partial<MagpieModel> & { id: string }> = [
	{
		id: "fake-model",
		provider: "fake",
		name: "Fake Model",
		contextWindow: 128_000,
		maxTokens: 8_192,
		reasoning: true,
		reasoningLevels: ["off", "low", "medium", "high"],
		inputModalities: ["text", "image"],
	},
];

export function toProtocolModel(raw: Partial<MagpieModel> & { id: string }): MagpieModel {
	return {
		id: raw.id,
		provider: raw.provider ?? "fake",
		name: raw.name ?? raw.id,
		contextWindow: raw.contextWindow ?? 128_000,
		maxTokens: raw.maxTokens ?? 8_192,
		reasoning: raw.reasoning ?? true,
		reasoningLevels: raw.reasoningLevels ?? ["off", "low", "medium", "high"],
		inputModalities: raw.inputModalities ?? ["text", "image"],
		...(raw.free !== undefined ? { free: raw.free } : {}),
		...(raw.pricing !== undefined ? { pricing: raw.pricing } : {}),
	};
}

function lastUserTextOf(messages: Array<{ role: string; content: unknown }> | undefined): string {
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role !== "user") continue;
		if (typeof m.content === "string") return m.content;
		if (Array.isArray(m.content)) {
			return m.content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
		}
	}
	return "";
}

export interface FakeGateway {
	/** 不含 /v1 的根地址（与 magpie.ensureReady().baseUrl 语义一致） */
	readonly baseUrl: string;
	readonly models: MagpieModel[];
	readonly requests: RecordedModelRequest[];
	/** 按顺序追加剧本（队列模式；带 match 的优先于纯顺序匹配） */
	enqueue(reply: ReplySource, opts?: { before?: Promise<unknown>; match?: RegExp; repeat?: boolean }): void;
	/** 添加按 prompt 正则匹配的持久/一次性规则 */
	addRule(rule: FakeRule): void;
	/** 显式挂起门：返回 release 函数；下一次命中的模型响应会等待它 */
	/** 创建并返回一个挂起门 Promise：传给 enqueue(reply, { before: p })，调 release() 放行 */
	holdNext(): { gate: Promise<void>; release: () => void };
	clearRequests(): void;
	close(): Promise<void>;
}

export async function startFakeGateway(options: FakeGatewayOptions = {}): Promise<FakeGateway> {
	const models = (options.models?.length ? options.models : DEFAULT_MODELS).map(toProtocolModel);
	const fallback = options.fallback ?? "error";
	const rules: FakeRule[] = [];
	const pendingReleases = new Set<() => void>();
	const sockets = new Set<import("node:net").Socket>();
	const requests: RecordedModelRequest[] = [];
	let nextCallId = 1;

	const server: Server = createServer((req, res) => {
		if (req.socket) {
			sockets.add(req.socket);
			req.socket.once("close", () => sockets.delete(req.socket));
		}
		void handleRequest(req, res).catch((err) => {
			if (res.destroyed || res.writableEnded) return;
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }));
		});
	});

	async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method === "GET" && url.pathname === "/api/hello") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ name: "magpie", version: "fake-test" }));
			return;
		}
		if (req.method === "GET" && url.pathname === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({
				object: "list",
				data: models.map((m) => ({
					id: m.id,
					object: "model",
					owned_by: m.provider,
					display_name: m.name,
					context_window: m.contextWindow,
					max_output_tokens: m.maxTokens,
					reasoning: m.reasoning,
					reasoning_levels: m.reasoningLevels,
					modalities: { input: m.inputModalities, output: ["text"] },
					...(m.free !== undefined ? { free: m.free } : {}),
					// magpie publishes per-token USD prices as strings under snake_case keys
					...(m.pricing
						? {
								pricing: {
									...(m.pricing.prompt !== undefined ? { prompt: String(m.pricing.prompt) } : {}),
									...(m.pricing.completion !== undefined ? { completion: String(m.pricing.completion) } : {}),
									...(m.pricing.cacheRead !== undefined ? { input_cache_read: String(m.pricing.cacheRead) } : {}),
									...(m.pricing.cacheWrite !== undefined ? { input_cache_write: String(m.pricing.cacheWrite) } : {}),
								},
							}
						: {}),
				})),
			}));
			return;
		}
		if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `not found: ${req.method} ${url.pathname}` } }));
			return;
		}

		const raw = await new Promise<string>((resolve, reject) => {
			let text = "";
			req.setEncoding("utf8");
			req.on("data", (chunk) => { text += chunk; });
			req.on("end", () => resolve(text));
			req.on("error", reject);
		});
		const body = JSON.parse(raw || "{}");
		const allUserText = Array.isArray(body.messages)
			? body.messages.filter((m: any) => m?.role === "user").map((m: any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join(String.fromCharCode(10))
			: "";
		const recorded: RecordedModelRequest = {
			index: requests.length,
			at: Date.now(),
			model: String(body.model ?? ""),
			stream: body.stream !== false,
			body,
			headers: { ...req.headers },
			lastUserText: lastUserTextOf(body.messages),
		};
		requests.push(recorded);

		// 匹配顺序：带 match 且命中的规则优先 → 无 match 的队列规则按 FIFO → fallback
		let selected: FakeRule | undefined;
		const matchedIndex = rules.findIndex((r) => r.match && r.match.test(allUserText || recorded.lastUserText));
		if (matchedIndex >= 0) {
			selected = rules[matchedIndex]!;
			if (!selected.repeat) rules.splice(matchedIndex, 1);
		} else {
			const fifoIndex = rules.findIndex((r) => !r.match);
			if (fifoIndex >= 0) {
				selected = rules[fifoIndex]!;
				rules.splice(fifoIndex, 1);
			}
		}

		let reply: FakeReply;
		let before = selected?.before;
		if (selected) {
			reply = typeof selected.reply === "function" ? await selected.reply(recorded) : selected.reply;
		} else if (fallback === "echo") {
			reply = { type: "text", text: recorded.lastUserText || "ok" };
		} else if (fallback !== "error") {
			reply = typeof fallback === "function" ? await fallback(recorded) : fallback;
		} else {
			reply = {
				type: "error",
				status: 500,
				message: `UNMATCHED_SCRIPT: no scripted reply left for prompt: ${recorded.lastUserText.slice(0, 200)}`,
			};
		}

		if (before) {
			let trackedRelease!: () => void;
			const tracker = new Promise<void>((r) => { trackedRelease = r; });
			pendingReleases.add(trackedRelease);
			await Promise.race([before.catch(() => undefined), tracker]);
			pendingReleases.delete(trackedRelease);
		}
		if (res.destroyed || res.writableEnded) return;

		if (reply.type === "error") {
			res.writeHead(reply.status ?? 500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: reply.message, type: "fake_gateway_error" } }));
			return;
		}

		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const send = (delta: Record<string, unknown>, finishReason: string | null = null) => {
			if (res.destroyed || res.writableEnded) return;
			const chunk = {
				id: "chatcmpl-fake",
				object: "chat.completion.chunk",
				created: 0,
				model: recorded.model || "fake-model",
				choices: [{ index: 0, delta, finish_reason: finishReason }],
			};
			res.write(`data: ${JSON.stringify(chunk)}\n\n`);
		};
		const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

		if (reply.type === "empty") {
			send({}, "stop");
		} else if (reply.type === "mid_stream_abort") {
			if (reply.text) send({ content: reply.text });
			res.destroy();
			return;
		} else if (reply.type === "text") {
			if (reply.thinking) send({ reasoning_content: reply.thinking });
			const size = Math.max(1, reply.chunkSize ?? 32);
			for (let i = 0; i < reply.text.length; i += size) {
				send({ content: reply.text.slice(i, i + size) });
				if (reply.chunkDelayMs) await sleep(reply.chunkDelayMs);
			}
			send({}, "stop");
		} else if (reply.type === "tool_calls") {
			if (reply.content) send({ content: reply.content });
			reply.calls.forEach((call, idx) => {
				send({
					tool_calls: [{
						index: idx,
						id: call.id ?? `call_fake_${nextCallId++}`,
						type: "function",
						function: { name: call.name, arguments: "" },
					}],
				});
			});
			// 参数分片发送，顺带覆盖客户端流式拼接逻辑
			reply.calls.forEach((call, idx) => {
				const json = JSON.stringify(call.arguments ?? {});
				const size = Math.max(1, Math.ceil(json.length / 3));
				for (let i = 0; i < json.length; i += size) {
					send({ tool_calls: [{ index: idx, function: { arguments: json.slice(i, i + size) } }] });
				}
			});
			send({}, "tool_calls");
		}

		const usageChunk = {
			id: "chatcmpl-fake",
			object: "chat.completion.chunk",
			created: 0,
			model: recorded.model || "fake-model",
			choices: [],
			usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
		};
		res.write(`data: ${JSON.stringify(usageChunk)}\n\n`);
		if (!res.destroyed && !res.writableEnded) {
			res.write("data: [DONE]\n\n");
			res.end();
		}
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;

	return {
		baseUrl: `http://127.0.0.1:${port}`,
		models,
		requests,
		enqueue(reply, opts) {
			rules.push({ reply, before: opts?.before, match: opts?.match, repeat: opts?.repeat });
		},
		addRule(rule) {
			rules.push(rule);
		},
		holdNext() {
			let release!: () => void;
			const gate = new Promise<void>((r) => { release = r; });
			return { gate, release };
		},
		clearRequests() {
			requests.length = 0;
		},
		async close() {
			rules.length = 0;
			// 先放行所有挂起中的剧本门，避免挂起连接导致 server.close 永久等待
			for (const release of pendingReleases) release();
			pendingReleases.clear();
			const closer = (server as Server & { closeAllConnections?: () => void }).closeAllConnections;
			closer?.call(server);
			await new Promise<void>((resolve) => server.close(() => resolve()));
			for (const sock of sockets) sock.destroy();
			sockets.clear();
		},
	};
}
