/**
 * Adaptive jitter buffer pacing for streaming deltas.
 *
 * Instead of "drain everything that arrived this frame" (which produces burst -> stall -> burst),
 * SmoothPacer releases text at a steady target cadence derived from the observed arrival rate,
 * and only accelerates when the backlog exceeds a short smoothing window (~280ms).
 */
export interface PacerConfig {
	/** Baseline characters per second when arrival rate is unknown (default 50). */
	baseCharsPerSec?: number;
	/** Bounds for the target cadence derived from upstream arrival rate. */
	minCharsPerSec?: number;
	maxCharsPerSec?: number;
	/** Backlog threshold in milliseconds of target output before catch-up kicks in. */
	catchUpAfterMs?: number;
}

export class SmoothPacer {
	private credit = 0;
	private lastArrivalAt = 0;
	private draining = false; // upstream finished: accelerate to clear remaining buffer smoothly
	private drainStartedAt = 0;
	private drainStartBacklog = 0;
	/** Sliding window of recent arrivals to measure true throughput over time. */
	private arrivals: { at: number; chars: number }[] = [];
	private readonly base: number;
	private readonly minRate: number;
	private readonly maxRate: number;
	private readonly catchUpAfterMs: number;

	constructor(config: PacerConfig = {}) {
		this.base = config.baseCharsPerSec ?? 80;
		this.minRate = config.minCharsPerSec ?? 40;
		this.maxRate = config.maxCharsPerSec ?? 600;
		// Tight 60ms steady-state buffer: playback tracks live generation closely, leaving almost no debt at the end.
		this.catchUpAfterMs = config.catchUpAfterMs ?? 60;
	}

	/** Enter finish-drain mode once upstream is done: play remaining tail at ~1.15x current cadence, not a fixed lump. */
	beginDrain(backlog: number, now: number): void {
		if (this.draining) return;
		this.draining = true;
		this.drainStartedAt = now;
		this.drainStartBacklog = backlog;
		this.drainRateCps = Math.max(this.targetCharsPerSec(now) * 1.12, backlog / 0.6);
	}

	private drainRateCps = 90;

	/** Record newly arrived characters (text or thinking) to estimate upstream throughput. */
	recordArrival(charCount: number, now: number): void {
		if (charCount <= 0) return;
		if (this.lastArrivalAt > 0 && now - this.lastArrivalAt > 2000) {
			// Model was silent thinking / calling tools: reset window so stale history does not distort rate.
			this.arrivals = [];
		}
		this.lastArrivalAt = now;
		this.arrivals.push({ at: now, chars: charCount });
	}

	/** True upstream arrival rate (chars/sec) measured over the trailing 3-second window. */
	observedRatePerSec(now = performance.now()): number {
		const cutoff = now - 3000;
		this.arrivals = this.arrivals.filter((a) => a.at >= cutoff);
		if (this.arrivals.length === 0) return 0;
		let chars = 0;
		for (const a of this.arrivals) chars += a.chars;
		// Divide by the full window span (clamped min 0.6s) so a burst right now cannot inflate instantaneous speed.
		const spanSec = Math.min(3, Math.max(0.6, (now - this.arrivals[0]!.at) / 1000));
		return chars / spanSec;
	}

	/** Target release rate in characters per second (slightly above observed rate so queue drains over time). */
	targetCharsPerSec(now = performance.now()): number {
		const observed = this.observedRatePerSec(now);
		const estimated = observed > 0 ? observed * 1.06 + 3 : this.base;
		return Math.min(this.maxRate, Math.max(this.minRate, estimated));
	}

	/**
	 * Compute how many characters to release this frame and how much to carry to the next frame.
	 * Pass a fraction of the frame budget forward via `advance(dtMs, backlog)` state.
	 */
	step(dtMs: number, backlog: number, now = performance.now()): number {
		if (this.draining) {
			if (backlog <= 0) {
				this.draining = false;
				return 0;
			}
			// Continue at a cadence just slightly faster than live playback; only speed up gently for large tails
			// (e.g. after a synchronous block of reasoning/tool output), never dumping a chunk all at once.
			const elapsed = now - this.drainStartedAt;
			const expectedRemaining = Math.max(0, this.drainStartBacklog - (this.drainRateCps * elapsed) / 1000);
			this.credit += (this.drainRateCps * Math.min(dtMs, 100)) / 1000;
			if (backlog > expectedRemaining * 1.5 && elapsed > 250) {
				this.credit += (backlog - expectedRemaining) * (Math.min(dtMs, 100) / 600);
			}
			const emit = Math.min(backlog, Math.floor(this.credit));
			if (emit > 0) this.credit -= emit;
			return emit;
		}

		const dtSec = Math.min(Math.max(dtMs, 1), 100) / 1000;
		const target = this.targetCharsPerSec(now);
		this.credit += target * dtSec;

		// Catch-up kicks in early and strongly once backlog exceeds a tight window, preventing end-of-stream debt.
		const softCap = (target * this.catchUpAfterMs) / 1000;
		if (backlog > softCap) {
			const excess = backlog - softCap;
			this.credit += excess * Math.min(1, dtSec / 0.35);
		}

		if (backlog === 0) {
			// Do not accumulate unlimited credit while idle; keep at most one frame's worth warm.
			this.credit = Math.min(this.credit, target * dtSec);
			return 0;
		}
		const emit = Math.min(backlog, Math.floor(this.credit));
		if (emit > 0) this.credit -= emit;
		return emit;
	}
}

/**
 * Consume up to `budget` text/thinking characters from ordered mixed deltas.
 * Non-streaming structural items (tool args etc.) ride along immediately; once a text item
 * is only partially consumed, everything after it stays queued for the next frame to preserve order.
 */
export function takeDeltaSlice<T extends { type: string; delta: string }>(
	queue: T[],
	budget: number,
): { batch: T[]; rest: T[] } {
	if (budget <= 0) return { batch: [], rest: queue };
	const batch: T[] = [];
	const rest: T[] = [];
	let remaining = budget;
	let deferred = false;

	for (const item of queue) {
		if (deferred) {
			rest.push(item);
			continue;
		}
		if (item.type !== "text" && item.type !== "thinking") {
			batch.push(item);
			continue;
		}
		if (item.delta.length <= remaining) {
			batch.push(item);
			remaining -= item.delta.length;
		} else {
			batch.push({ ...item, delta: item.delta.slice(0, remaining) });
			rest.push({ ...item, delta: item.delta.slice(remaining) });
			remaining = 0;
			deferred = true;
		}
	}
	return { batch, rest };
}
