/**
 * 跨插件命名服务总线（插件叠插件）：
 * - 插件 A `provide("tts", { speak })`；
 * - 插件 B `wrap("tts", (orig) => ({ ...orig, speak: (t) => orig.speak(`[增强] ${t}`) }))`；
 * - 插件 C `call("tts", "speak", "你好")` 或 `get("tts").speak(...)` 自动穿过所有装饰层。
 * 所有 `get()` 返回动态 Proxy，后注册的 `wrap` 立即对先前已获取的引用生效；provider 卸载时整体回收。
 */
interface ServiceRecord {
	ownerPluginId: string;
	base: Record<string, unknown>;
	decorators: Array<{ owner: string; fn: (orig: Record<string, unknown>) => Record<string, unknown> }>;
}

export class ServiceBus {
	private readonly services = new Map<string, ServiceRecord>();
	private readonly lazyDecorators = new Map<string, Array<{ owner: string; fn: (orig: Record<string, unknown>) => Record<string, unknown> }>>();
	private readonly changeListeners = new Set<(name: string) => void>();

	provide(ownerPluginId: string, name: string, impl: Record<string, unknown>, opts?: { replace?: boolean }): () => void {
		const key = this.normalize(name);
		if (!impl || typeof impl !== "object") throw new Error(`Service "${key}" impl must be an object`);
		const existing = this.services.get(key);
		if (existing && !opts?.replace) throw new Error(`Service "${key}" is already provided`);
		// replace 模式：转移装饰层到新 base，并返回的 dispose 只在当前仍持有该记录时清理
		const rec: ServiceRecord = { ownerPluginId, base: impl, decorators: existing ? [...existing.decorators] : [] };
		this.services.set(key, rec);
		// 合并此前针对未上线服务注册的延迟装饰器
		const pending = this.lazyDecorators.get(key);
		if (pending?.length) rec.decorators.push(...pending.splice(0));
		this.notify(key);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			if (this.services.get(key) === rec) {
				if (existing && opts?.replace) {
					// 若覆盖者停用，恢复原服务实现（叠放恢复）
					this.services.set(key, { ...existing, decorators: existing.decorators.filter((d) => d.owner !== ownerPluginId) });
				} else {
					this.services.delete(key);
				}
				this.notify(key);
			}
		};
	}

	wrap(ownerPluginId: string, name: string, decorator: (original: Record<string, unknown>) => Record<string, unknown>): () => void {
		const key = this.normalize(name);
		if (typeof decorator !== "function") throw new Error("Service decorator must be a function");
		const rec = this.services.get(key);
		const entry = { owner: ownerPluginId, fn: decorator };
		if (rec) rec.decorators.push(entry);
		else {
			// 延迟装饰：服务未上线时先登记，provider 后注册时自动应用
			const list = this.lazyDecorators.get(key) ?? [];
			list.push(entry);
			this.lazyDecorators.set(key, list);
		}
		this.notify(key);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			const cur = this.services.get(key);
			if (cur) {
				const idx = cur.decorators.indexOf(entry);
				if (idx >= 0) cur.decorators.splice(idx, 1);
			}
			const lazy = this.lazyDecorators.get(key);
			if (lazy) {
				const i = lazy.indexOf(entry);
				if (i >= 0) lazy.splice(i, 1);
				if (lazy.length === 0) this.lazyDecorators.delete(key);
			}
			this.notify(key);
		};
	}

	get(name: string): Record<string, unknown> | undefined {
		const key = this.normalize(name);
		const rec = this.services.get(key);
		if (!rec) return undefined;
		// 动态代理：每次属性访问时现场求值最新装饰链（保证装饰增删即时生效且引用稳定）
		return new Proxy({} as Record<string, unknown>, {
			get: (_target, prop) => {
				const current = this.services.get(key) ?? rec;
				let obj = current.base;
				for (const d of current.decorators) {
					try {
						const next = d.fn(obj);
						if (next && typeof next === "object") obj = next;
					} catch {
						// 装饰器异常隔离：忽略坏装饰层，保住底层服务可用
					}
				}
				const val = Reflect.get(obj, prop) as unknown;
				return typeof val === "function" ? (val as (...a: unknown[]) => unknown).bind(obj) : val;
			},
			has: (_t, prop) => {
				const cur = this.resolve(key);
				return cur ? Reflect.has(cur, prop) : false;
			},
		});
	}

	private resolve(key: string): Record<string, unknown> | undefined {
		const rec = this.services.get(key);
		if (!rec) return undefined;
		let obj = rec.base;
		for (const d of rec.decorators) {
			try {
				const next = d.fn(obj);
				if (next && typeof next === "object") obj = next;
			} catch {
				// ignore broken decorator
			}
		}
		return obj;
	}

	has(name: string): boolean {
		return this.services.has(name);
	}

	list(): string[] {
		return [...this.services.keys()].sort();
	}

	async call(name: string, method: string, ...args: unknown[]): Promise<unknown> {
		const svc = this.get(name);
		if (!svc) throw new Error(`Plugin service "${name}" not found (provider may be disabled)`);
		const fn = svc[method];
		if (typeof fn !== "function") throw new Error(`Service "${name}" has no method "${method}"`);
		return (fn as (...a: unknown[]) => unknown)(...args);
	}

	onChange(cb: (name: string) => void): () => void {
		this.changeListeners.add(cb);
		return () => this.changeListeners.delete(cb);
	}

	disposePlugin(pluginId: string): void {
		for (const [key, rec] of [...this.services.entries()]) {
			if (rec.ownerPluginId === pluginId) {
				this.services.delete(key);
				this.notify(key);
				continue;
			}
			const next = rec.decorators.filter((d) => d.owner !== pluginId);
			if (next.length !== rec.decorators.length) rec.decorators = next;
		}
		for (const [key, list] of [...this.lazyDecorators.entries()]) {
			const next = list.filter((d) => d.owner !== pluginId);
			if (next.length === 0) this.lazyDecorators.delete(key);
			else if (next.length !== list.length) this.lazyDecorators.set(key, next);
		}
	}

	clear(): void {
		this.services.clear();
		this.lazyDecorators.clear();
	}

	private normalize(name: string): string {
		const n = String(name || "").trim();
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(n)) throw new Error(`Invalid service name: ${name}`);
		return n;
	}

	private notify(name: string): void {
		for (const cb of [...this.changeListeners]) {
			try {
				cb(name);
			} catch {
				// ignore
			}
		}
	}
}
