import type { ServerEvent } from "@app/protocol";

type Listener = (event: ServerEvent) => void;

/** Process-local fan-out for WebSocket clients. */
export class EventBus {
	private readonly listeners = new Set<Listener>();

	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	publish(event: ServerEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// A broken listener must never break the producer.
			}
		}
	}
}
