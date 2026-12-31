/**
 * 能力契约与版本协商总线（`host.services.capabilities`）：
 * - 按能力名（如 `vector-store`）发现多个实现，按 priority（小者优先）与健康度路由；
 * - 支持 JSON Schema 参数（数组元组或对象 args[0]）与返回值校验；
 * - 带超时、统一错误码、健康检查与变更订阅。
 */
interface CapabilityProvider {
	capability: string;
	version: string;
	impl: Record<string, unknown>;
	ownerPluginId: string;
	priority: number;
	schema?: Record<string, { params?: Record<string, unknown>; result?: Record<string, unknown> }>;
	health?: () => Promise<boolean> | boolean;
	seq: number;
}

export class CapabilityRegistry {
	private readonly providers = new Map<string, CapabilityProvider[]>();
	private readonly listeners = new Set<() => void>();
	private seq = 0;

	provide(ownerPluginId: string, def: {
		capability: string;
		version: string;
		impl: Record<string, unknown>;
		priority?: number;
		schema?: Record<string, { params?: Record<string, unknown>; result?: Record<string, unknown> }>;
		health?: () => Promise<boolean> | boolean;
	}): () => void {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(def.capability)) throw new Error(`Invalid capability name: ${def.capability}`);
		if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(def.version)) throw new Error(`Invalid semver for capability: ${def.version}`);
		if (!def.impl || typeof def.impl !== "object") throw new Error("Capability impl must be an object");
		const entry: CapabilityProvider = {
			capability: def.capability,
			version: def.version,
			impl: def.impl,
			ownerPluginId,
			priority: def.priority ?? 100,
			...(def.schema ? { schema: def.schema } : {}),
			...(def.health ? { health: def.health } : {}),
			seq: ++this.seq,
		};
		const list = this.providers.get(def.capability) ?? [];
		list.push(entry);
		this.providers.set(def.capability, list);
		this.notify();
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			const cur = this.providers.get(def.capability);
			if (!cur) return;
			const next = cur.filter((x) => x !== entry);
			if (next.length === 0) this.providers.delete(def.capability);
			else this.providers.set(def.capability, next);
			this.notify();
		};
	}

	list(capability?: string): Array<{ capability: string; version: string; ownerPluginId: string; priority: number }> {
		const caps = capability ? [capability] : [...this.providers.keys()].sort();
		const out: Array<{ capability: string; version: string; ownerPluginId: string; priority: number }> = [];
		for (const c of caps) {
			for (const p of this.providers.get(c) ?? []) {
				out.push({ capability: c, version: p.version, ownerPluginId: p.ownerPluginId, priority: p.priority });
			}
		}
		return out;
	}

	async invoke<T = unknown>(capability: string, method: string, ...args: unknown[]): Promise<T> {
		const list = (this.providers.get(capability) ?? []).sort((a, b) => a.priority - b.priority || a.seq - b.seq);
		if (list.length === 0) throw new Error(`No provider registered for capability "${capability}"`);
		let lastErr: unknown;
		for (const provider of list) {
			if (provider.health) {
				try { if (!(await provider.health())) continue; } catch { continue; }
			}
			const fn = provider.impl[method];
			if (typeof fn !== "function") { lastErr = new Error(`Capability "${capability}" has no method "${method}"`); continue; }
			const methodSchema = provider.schema?.[method];
			try {
				if (methodSchema?.params) validateAgainstSchema(args, methodSchema.params, `params of ${capability}.${method}`);
				const res = await Promise.race([
					Promise.resolve().then(() => (fn as (...a: unknown[]) => unknown).apply(provider.impl, args)),
					new Promise<never>((_, reject) => {
						const t = setTimeout(() => reject(new Error(`Capability "${capability}.${method}" timed out`)), 30_000);
						t.unref?.();
					}),
				]);
				if (methodSchema?.result) validateAgainstSchema(res, methodSchema.result, `result of ${capability}.${method}`);
				return res as T;
			} catch (err) {
				lastErr = err;
			}
		}
		throw lastErr instanceof Error ? lastErr : new Error(`Capability "${capability}.${method}" failed`);
	}

	disposePlugin(pluginId: string): void {
		let changed = false;
		for (const [cap, list] of [...this.providers.entries()]) {
			const next = list.filter((p) => p.ownerPluginId !== pluginId);
			if (next.length !== list.length) {
				changed = true;
				if (next.length === 0) this.providers.delete(cap);
				else this.providers.set(cap, next);
			}
		}
		if (changed) this.notify();
	}

	onChange(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	private notify(): void {
		for (const cb of [...this.listeners]) { try { cb(); } catch { /* ignore */ } }
	}
}

/** 轻量 JSON Schema 子集校验：type / properties / required / items / enum / minimum / maximum / pattern */
export function validateAgainstSchema(value: unknown, schema: Record<string, unknown>, path = "value"): void {
	if (!schema || typeof schema !== "object") return;
	if (Array.isArray(schema.enum) && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
		throw new Error(`Schema validation failed at ${path}: value not in enum`);
	}
	const type = schema.type as string | undefined;
	if (type) {
		const types = Array.isArray(type) ? (type as string[]) : [type];
		const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value;
		const ok = types.some((t) => t === actual || (t === "number" && actual === "integer"));
		if (!ok) throw new Error(`Schema validation failed at ${path}: expected ${types.join("|")}, got ${actual}`);
	}
	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) throw new Error(`Schema validation failed at ${path}: < minimum`);
		if (typeof schema.maximum === "number" && value > schema.maximum) throw new Error(`Schema validation failed at ${path}: > maximum`);
	}
	if (typeof value === "string" && typeof schema.pattern === "string") {
		if (!new RegExp(schema.pattern).test(value)) throw new Error(`Schema validation failed at ${path}: pattern mismatch`);
	}
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const obj = value as Record<string, unknown>;
		for (const req of (schema.required as string[] | undefined) ?? []) {
			if (!(req in obj)) throw new Error(`Schema validation failed at ${path}: missing required "${req}"`);
		}
		const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
		if (props) {
			for (const [k, sub] of Object.entries(props)) {
				if (k in obj && sub) validateAgainstSchema(obj[k], sub, `${path}.${k}`);
			}
		}
	}
	if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
		value.forEach((item, i) => validateAgainstSchema(item, schema.items as Record<string, unknown>, `${path}[${i}]`));
	}
}
