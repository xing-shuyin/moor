import type { PipelineAroundHandler, PipelineBailHandler, PipelineHandler, PipelineHookContext } from "@app/plugin-sdk";

export interface PipelineRegistrationOptions {
	priority?: number;
	failClosed?: boolean;
	timeoutMs?: number;
	/** 插件拓扑深度：被依赖的插件钩子先执行（同 priority 下保证插件叠插件顺序稳定） */
	depth?: number;
	pluginId: string;
	epoch?: number;
}

interface HookEntry {
	id: number;
	point: string;
	priority: number;
	depth: number;
	seq: number;
	pluginId: string;
	timeoutMs: number;
	failClosed: boolean;
	kind: "waterfall" | "bail" | "around";
	fn: (...args: any[]) => any;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * 宿主全流程管线总线（插件叠插件的核心）：
 * - waterfall：上一个插件的输出作为下一个插件的输入；
 * - bail：首个非 undefined 返回立即短路；
 * - around：洋葱中间件，后注册的包装器包在最外层（priority 大者外层，方便后装插件包裹先装插件）。
 * 同一点位允许多个插件无限叠加；注销按句柄精确移除；回调抛错默认隔离放行（failClosed=true 时抛出）。
 */
export class PipelineBus {
	private readonly hooks = new Map<string, HookEntry[]>();
	private seq = 0;
	private nextId = 1;
	private readonly logger: Pick<Console, "warn" | "error">;
	/** 各点位实时回调数（自省） */
	onCountChange?: (point: string, count: number) => void;
	/** 钩子执行观测回调（供 TelemetryService 记录每次调用耗时与错误） */
	onHookExecuted?: (pluginId: string, point: string, ms: number, ok: boolean, err?: unknown, timedOut?: boolean) => void;

	constructor(logger: Pick<Console, "warn" | "error"> = console) {
		this.logger = logger;
	}

	onWaterfall<T>(point: string, fn: PipelineHandler<T>, opts: PipelineRegistrationOptions & { failClosed?: boolean }): () => void {
		return this.add(point, "waterfall", fn as (...a: any[]) => any, opts);
	}

	onBail<T, R>(point: string, fn: PipelineBailHandler<T, R>, opts: PipelineRegistrationOptions): () => void {
		return this.add(point, "bail", fn as (...a: any[]) => any, opts);
	}

	onAround<T, R>(point: string, fn: PipelineAroundHandler<T, R>, opts: PipelineRegistrationOptions): () => void {
		return this.add(point, "around", fn as (...a: any[]) => any, opts);
	}

	count(point?: string): number {
		if (point !== undefined) return this.hooks.get(point)?.length ?? 0;
		let n = 0;
		for (const list of this.hooks.values()) n += list.length;
		return n;
	}

	points(): string[] {
		return [...this.hooks.entries()].filter(([, l]) => l.length > 0).map(([p]) => p).sort();
	}

	disposePlugin(pluginId: string): void {
		for (const [point, list] of [...this.hooks.entries()]) {
			const kept = list.filter((h) => h.pluginId !== pluginId);
			if (kept.length !== list.length) {
				if (kept.length === 0) this.hooks.delete(point);
				else this.hooks.set(point, kept);
				this.onCountChange?.(point, kept.length);
			}
		}
	}

	clear(): void {
		this.hooks.clear();
	}

	/**
	 * 同步 waterfall（供 EventBus.publish 等同步路径使用）：
	 * 仅执行非 async 返回 Promise 之外的同步值；若处理器返回 Promise 则跳过该异步结果（不阻塞同步发布）。
	 */
	waterfallSync<T>(point: string, initial: T, baseCtx?: Partial<PipelineHookContext>): T | null {
		const list = this.listFor(point, "waterfall");
		let current: T | null = initial;
		for (const entry of list) {
			if (current === null) return null;
			try {
				const out = entry.fn(current, this.ctxOf(point, entry.pluginId, baseCtx));
				if (out && typeof (out as { then?: unknown }).then === "function") continue;
				if (out === null) return null;
				if (out !== undefined) current = out as T;
			} catch (err) {
				this.logger.warn(`[plugins] sync waterfall "${point}" failed in ${entry.pluginId}:`, err instanceof Error ? err.message : err);
			}
		}
		return current;
	}

	async waterfall<T>(point: string, initial: T, baseCtx?: Partial<PipelineHookContext>): Promise<T> {
		const list = this.listFor(point, "waterfall");
		if (list.length === 0) return initial;
		let current = initial;
		for (const entry of list) {
			try {
				const out = await this.invoke(entry, [current, this.ctxOf(point, entry.pluginId, baseCtx)]);
				if (out !== undefined) current = out as T;
			} catch (err) {
				this.logger.warn(`[plugins] waterfall "${point}" failed in ${entry.pluginId}:`, err instanceof Error ? err.message : err);
				if (entry.failClosed) throw err;
			}
		}
		return current;
	}

	async bail<T, R = unknown>(point: string, value: T, baseCtx?: Partial<PipelineHookContext>): Promise<R | undefined> {
		const list = this.listFor(point, "bail");
		for (const entry of list) {
			try {
				const res = await this.invoke(entry, [value, this.ctxOf(point, entry.pluginId, baseCtx)]);
				if (res !== undefined) return res as R;
			} catch (err) {
				this.logger.warn(`[plugins] bail "${point}" failed in ${entry.pluginId}:`, err instanceof Error ? err.message : err);
				if (entry.failClosed) throw err;
			}
		}
		return undefined;
	}

	/** around 管线：从最内层（内置实现）向外按 priority 升序包裹，priority 最大的最外层。 */
	async around<T, R = T>(point: string, initial: T, terminal: (value: T) => Promise<R> | R, baseCtx?: Partial<PipelineHookContext>): Promise<R> {
		const list = [...this.listFor(point, "around")].reverse();
		let idx = -1;
		const ctx = this.ctxOf(point, "host", baseCtx);
		const dispatch = async (pos: number, value: T): Promise<R> => {
			if (pos <= idx) throw new Error(`Pipeline "${point}" next() called multiple times`);
			idx = pos;
			if (pos >= list.length) return terminal(value);
			const entry = list[pos]!;
			const entryCtx: PipelineHookContext = { ...ctx, pluginId: entry.pluginId };
			let called = false;
			const next = (nextValue?: T) => {
				if (called) return Promise.reject(new Error(`next() already called in plugin "${entry.pluginId}"`));
				called = true;
				return dispatch(pos + 1, nextValue === undefined ? value : nextValue);
			};
			try {
				return (await this.invoke(entry, [value, next, entryCtx])) as R;
			} catch (err) {
				if (entry.failClosed) throw err;
				this.logger.warn(`[plugins] around "${point}" failed in ${entry.pluginId}:`, err instanceof Error ? err.message : err);
				// 异常时保底走剩余链路（若插件自身已调用 next 并抛错，则直接执行终端避免重复调用）
				return called ? terminal(value) : dispatch(pos + 1, value);
			}
		};
		return dispatch(0, initial);
	}

	private listFor(point: string, kind: HookEntry["kind"]): HookEntry[] {
		const all = this.hooks.get(point) ?? [];
		const out = all.filter((e) => e.kind === kind);
		out.sort((a, b) => a.priority - b.priority || a.depth - b.depth || a.seq - b.seq);
		return out;
	}

	private add(point: string, kind: HookEntry["kind"], fn: (...args: any[]) => any, opts: PipelineRegistrationOptions): () => void {
		if (!point || typeof point !== "string") throw new Error("Pipeline point must be a non-empty string");
		if (typeof fn !== "function") throw new Error(`Pipeline handler for "${point}" must be a function`);
		const entry: HookEntry = {
			id: this.nextId++,
			point,
			priority: Number.isFinite(opts.priority) ? Number(opts.priority) : 100,
			depth: opts.depth ?? 0,
			seq: ++this.seq,
			pluginId: opts.pluginId || "anonymous",
			timeoutMs: opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS,
			failClosed: opts.failClosed === true,
			kind,
			fn,
		};
		const list = this.hooks.get(point) ?? [];
		list.push(entry);
		this.hooks.set(point, list);
		this.onCountChange?.(point, list.length);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			const cur = this.hooks.get(point);
			if (!cur) return;
			const next = cur.filter((e) => e.id !== entry.id);
			if (next.length === 0) this.hooks.delete(point);
			else this.hooks.set(point, next);
			this.onCountChange?.(point, next.length);
		};
	}

	private ctxOf(point: string, pluginId: string, base?: Partial<PipelineHookContext>): PipelineHookContext {
		return { point, pluginId, signal: base?.signal };
	}

	private invoke(entry: HookEntry, args: unknown[]): Promise<unknown> {
		const started = Date.now();
		return new Promise((resolve, reject) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				const err = new Error(`Pipeline hook timed out after ${entry.timeoutMs}ms (plugin=${entry.pluginId})`);
				this.onHookExecuted?.(entry.pluginId, entry.point, Date.now() - started, false, err, true);
				reject(err);
			}, entry.timeoutMs);
			timer.unref?.();
			Promise.resolve()
				.then(() => entry.fn(...args))
				.then(
					(v) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						this.onHookExecuted?.(entry.pluginId, entry.point, Date.now() - started, true);
						resolve(v);
					},
					(e) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						this.onHookExecuted?.(entry.pluginId, entry.point, Date.now() - started, false, e, false);
						reject(e);
					},
				);
		});
	}
}
