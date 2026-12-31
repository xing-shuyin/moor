import type { ServerEvent } from "@app/protocol";

type Listener = (event: ServerEvent) => void;

/** Process-local fan-out for WebSocket clients. */
export class EventBus {
	private readonly listeners = new Set<Listener>();
	private interceptor: ((event: ServerEvent) => ServerEvent | null | undefined) | null = null;

	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** 插件系统可挂接 WS 出站事件拦截器：返回修改后的 event，或返回 null 丢弃该广播。 */
	setInterceptor(fn: ((event: ServerEvent) => ServerEvent | null | undefined) | null): void {
		this.interceptor = fn;
	}

	/** 供拦截器在需要时重新投递（不递归触发拦截器）。 */
	rawPublish(event: ServerEvent): void {
		this.fanout(event);
	}

	publish(event: ServerEvent): void {
		if (this.interceptor) {
			let next: ServerEvent | null | undefined;
			try {
				next = this.interceptor(event);
			} catch {
				next = event;
			}
			if (!next) return;
			this.fanout(next);
			return;
		}
		this.fanout(event);
	}

	private fanout(event: ServerEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// A broken listener must never break the producer.
			}
		}
	}
}
