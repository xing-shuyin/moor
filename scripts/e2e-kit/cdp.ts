/**
 * 原生 CDP 客户端（零依赖，使用 Node 内置 WebSocket）。
 * 负责请求/响应配对、事件环形缓冲、控制台消息与页面异常采集。
 */
import { sleep } from "./net.js";

export interface CdpEvent {
	method: string;
	params?: any;
	at: number;
}

export interface ConsoleMessage {
	level: string;
	text: string;
	at: number;
}

export class CdpClient {
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	private readonly handlers = new Map<string, Set<(params: any) => void>>();
	private readonly eventLog: CdpEvent[] = [];
	readonly consoleMessages: ConsoleMessage[] = [];
	readonly pageErrors: string[] = [];
	closed = false;

	private constructor(
		private readonly ws: WebSocket,
		private readonly eventLogLimit = 200,
	) {
		ws.addEventListener("message", (event) => {
			const msg = JSON.parse(String(event.data)) as {
				id?: number;
				result?: unknown;
				error?: { message?: string };
				method?: string;
				params?: unknown;
			};
			if (typeof msg.id !== "number") {
				if (!msg.method) return;
				this.recordEvent(msg.method, msg.params);
				return;
			}
			const waiter = this.pending.get(msg.id);
			if (!waiter) return;
			this.pending.delete(msg.id);
			if (msg.error) waiter.reject(new Error(msg.error.message ?? "CDP error"));
			else waiter.resolve(msg.result);
		});
		ws.addEventListener("close", () => {
			this.closed = true;
			for (const waiter of this.pending.values()) waiter.reject(new Error("CDP socket closed"));
			this.pending.clear();
		});
	}

	static async connect(url: string): Promise<CdpClient> {
		const ws = new WebSocket(url);
		await new Promise<void>((resolveOpen, reject) => {
			ws.addEventListener("open", () => resolveOpen(), { once: true });
			ws.addEventListener("error", () => reject(new Error(`Failed to connect to CDP at ${url}`)), { once: true });
		});
		return new CdpClient(ws);
	}

	private recordEvent(method: string, params: any): void {
		this.eventLog.push({ method, params, at: Date.now() });
		if (this.eventLog.length > this.eventLogLimit) this.eventLog.shift();
		if (method === "Runtime.consoleAPICalled") {
			const text = (params?.args ?? [])
				.map((arg: any) => (typeof arg?.value === "string" ? arg.value : (arg?.description ?? arg?.value ?? "")))
				.join(" ");
			this.consoleMessages.push({ level: String(params?.type ?? "log"), text, at: Date.now() });
		} else if (method === "Runtime.exceptionThrown") {
			const details = params?.exceptionDetails;
			this.pageErrors.push(String(details?.exception?.description ?? details?.text ?? "unknown page error"));
		} else if (method === "Log.entryAdded") {
			const entry = params?.entry;
			if (entry?.level === "error") this.consoleMessages.push({ level: "error", text: String(entry.text ?? ""), at: Date.now() });
		}
		const listeners = this.handlers.get(method);
		if (listeners) for (const listener of listeners) listener(params);
	}

	/** 最近 CDP 事件（诊断用）。 */
	get events(): readonly CdpEvent[] {
		return this.eventLog;
	}

	/** 订阅某个 CDP 事件；返回取消订阅函数。 */
	on(method: string, handler: (params: any) => void): () => void {
		let set = this.handlers.get(method);
		if (!set) {
			set = new Set();
			this.handlers.set(method, set);
		}
		set.add(handler);
		return () => set!.delete(handler);
	}

	send(method: string, params: Record<string, unknown> = {}): Promise<any> {
		const id = this.nextId++;
		return new Promise((resolveCall, rejectCall) => {
			if (this.closed) {
				rejectCall(new Error(`CDP socket closed before ${method}`));
				return;
			}
			this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	async evaluate<T>(expression: string): Promise<T> {
		const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
		if (result?.exceptionDetails) {
			throw new Error(`Page evaluation failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
		}
		return result?.result?.value as T;
	}

	async waitFor<T>(expression: string, timeoutMs = 10_000, label = expression): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		let lastError: unknown;
		while (Date.now() < deadline) {
			try {
				const value = await this.evaluate<T>(expression);
				if (value) return value;
			} catch (error) {
				lastError = error;
			}
			await sleep(80);
		}
		throw new Error(`Timed out waiting for ${label}: ${lastError instanceof Error ? lastError.message : ""}`);
	}

	close(): void {
		try {
			this.ws.close();
		} catch {}
	}
}
