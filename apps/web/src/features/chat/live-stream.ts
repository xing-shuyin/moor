import { useSyncExternalStore } from "react";

/**
 * Streaming text buffer for the in-flight step, kept OUTSIDE React state.
 *
 * Per-delta appends happen up to once per animation frame; holding them in `ChatView` state made every
 * frame re-render the whole chat view (transcript, cards, composer, docked strips) just to grow one
 * string. With an external store only the leaf components that display the text (the streaming answer
 * tail / thinking body / collapsed header preview) subscribe and re-render, so the per-frame React
 * work is constant no matter how long the conversation or the composer markup is.
 */
export class LiveTextBuffer {
	private value = "";
	private readonly listeners = new Set<() => void>();

	/** Snapshot is a plain string: identical value → React bails out of the re-render. */
	readonly getSnapshot = (): string => this.value;

	readonly subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};

	/** Append streamed characters (no-op for empty deltas so idle frames never notify). */
	append(delta: string): void {
		if (!delta) return;
		this.value += delta;
		this.emit();
	}

	clear(): void {
		if (this.value === "") return;
		this.value = "";
		this.emit();
	}

	get isEmpty(): boolean {
		return this.value === "";
	}

	private emit(): void {
		// Copy: a listener may unsubscribe (component unmount) while we iterate.
		for (const listener of [...this.listeners]) listener();
	}
}

/** Subscribe to a live text buffer; returns "" until the step streams characters. */
export function useLiveText(buffer: LiveTextBuffer): string {
	return useSyncExternalStore(buffer.subscribe, buffer.getSnapshot, buffer.getSnapshot);
}
