type WaterfallFn<T> = (value: T) => T | undefined | Promise<T | undefined>;

interface Entry<T> {
	fn: WaterfallFn<T>;
	priority: number;
	seq: number;
}

/**
 * 前端全流程管线（轻量、同步/异步兼容）：
 * 点位如 `prompt:submit`（发送消息前改写文本）、`ws:inbound`（WS 入站事件分发前观察/变换）。
 */
export class ClientPipeline {
	private readonly hooks = new Map<string, Entry<any>[]>();
	private seq = 0;

	on<T>(point: string, fn: WaterfallFn<T>, opts?: { priority?: number }): () => void {
		const entry: Entry<T> = { fn, priority: opts?.priority ?? 100, seq: ++this.seq };
		const list = this.hooks.get(point) ?? [];
		list.push(entry as Entry<any>);
		this.hooks.set(point, list);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			const cur = this.hooks.get(point);
			if (!cur) return;
			const next = cur.filter((e) => e.seq !== entry.seq);
			if (next.length === 0) this.hooks.delete(point);
			else this.hooks.set(point, next);
		};
	}

	async run<T>(point: string, initial: T): Promise<T> {
		const list = (this.hooks.get(point) ?? []).slice().sort((a, b) => a.priority - b.priority || a.seq - b.seq);
		let value = initial;
		for (const entry of list) {
			try {
				const out = await entry.fn(value);
				if (out !== undefined) value = out;
			} catch (err) {
				console.warn(`[plugin-pipeline] ${point} handler failed`, err);
			}
		}
		return value;
	}

	/** 同步运行：仅同步钩子生效（适合 WS 消息高频分发）。 */
	runSync<T>(point: string, initial: T): T {
		const list = (this.hooks.get(point) ?? []).slice().sort((a, b) => a.priority - b.priority || a.seq - b.seq);
		let value = initial;
		for (const entry of list) {
			try {
				const out = entry.fn(value);
				if (out && typeof (out as Promise<unknown>).then === "function") continue;
				if (out !== undefined) value = out;
			} catch {
				// isolate
			}
		}
		return value;
	}

	clear(): void {
		this.hooks.clear();
	}
}

/** 插件间前端命令总线 */
export class ClientCommandBus {
	private readonly commands = new Map<string, (args?: unknown) => unknown | Promise<unknown>>();

	register(name: string, fn: (args?: unknown) => unknown | Promise<unknown>): () => void {
		this.commands.set(name, fn);
		return () => {
			if (this.commands.get(name) === fn) this.commands.delete(name);
		};
	}

	invoke(name: string, args?: unknown): Promise<unknown> {
		const fn = this.commands.get(name);
		if (!fn) return Promise.reject(new Error(`Client command "${name}" is not registered`));
		return Promise.resolve(fn(args));
	}

	list(): string[] {
		return [...this.commands.keys()].sort();
	}
}

export const clientPipeline = new ClientPipeline();
export const clientCommandBus = new ClientCommandBus();
