import type { DisposeFn } from "@app/plugin-sdk";

/**
 * 插件单次激活实例的唯一生命周期状态源。
 * - onDispose(fn)：登记清理函数，返回幂等注销句柄（供插件手动提前注销）；closed 时立即执行 fn。
 * - effect(fn)：登记宿主托管的清理函数（无返回句柄需求，或外部桥接注销函数）。
 * - dispose()：标记 closed -> abort signal -> 逆序回收所有清理函数（容忍异步清理与单个异常），整体只执行一次。
 */
export class PluginInstance {
	readonly closedSignal: AbortSignal;
	closed = false;
	private readonly controller = new AbortController();
	private readonly disposers: Array<() => Promise<void>> = [];
	private disposingPromise: Promise<void> | null = null;

	constructor(
		readonly pluginId: string,
		readonly epoch: number,
	) {
		this.closedSignal = this.controller.signal;
	}

	onDispose(fn: () => void | Promise<void>): DisposeFn {
		let disposed = false;
		const run = (): Promise<void> => {
			if (disposed) return Promise.resolve();
			disposed = true;
			try {
				return Promise.resolve(fn()).then(
					() => undefined,
					() => undefined,
				);
			} catch {
				return Promise.resolve();
			}
		};
		if (this.closed) {
			void run();
			return () => {};
		}
		this.disposers.push(run);
		return () => {
			void run();
		};
	}

	effect(fn: () => void | Promise<void>): void {
		this.onDispose(fn);
	}

	/**
	 * 桥接注册守卫：对已注册成功的底层注销函数，统一包装为实例托管、手动调用也幂等的句柄。
	 */
	guardDispose(unregister: () => void | Promise<void>): DisposeFn {
		return this.onDispose(unregister);
	}

	async dispose(): Promise<void> {
		if (this.disposingPromise) return this.disposingPromise;
		this.closed = true;
		this.controller.abort();
		this.disposingPromise = (async () => {
			const list = [...this.disposers].reverse();
			this.disposers.length = 0;
			await Promise.allSettled(list.map((run) => run()));
		})();
		return this.disposingPromise;
	}
}
