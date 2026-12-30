import { stripRaw } from "./envelope.mjs";

/** 内存环形缓冲：给每条入站消息分配单调 seq，按容量丢弃最旧消息。 */
export class Inbox {
	constructor({ capacity = 200 } = {}) {
		this.capacity = Math.max(10, Math.floor(Number(capacity) || 200));
		this.items = [];
		this.seq = 0;
	}

	setCapacity(capacity) {
		const next = Math.max(10, Math.floor(Number(capacity) || this.capacity));
		this.capacity = next;
		while (this.items.length > this.capacity) this.items.shift();
	}

	push(envelope) {
		const record = { seq: ++this.seq, ...envelope };
		this.items.push(record);
		while (this.items.length > this.capacity) this.items.shift();
		return record;
	}

	list({ limit = 20, kind = "", targetKey = "", since, includeRaw = false } = {}) {
		let out = this.items;
		if (since !== undefined && since !== null && since !== "") {
			const n = Number(since);
			if (Number.isFinite(n)) out = out.filter((m) => m.seq > n);
		}
		if (kind) out = out.filter((m) => m.kind === kind);
		if (targetKey) out = out.filter((m) => m.target?.targetKey === targetKey);
		const max = Math.max(1, Math.min(500, Math.floor(Number(limit) || 20)));
		out = out.slice(-max);
		return out.map((m) => (includeRaw ? m : stripRaw(m)));
	}

	get(id) {
		const key = String(id ?? "");
		if (!key) return null;
		for (let i = this.items.length - 1; i >= 0; i--) {
			if (this.items[i].id === key) return this.items[i];
		}
		return null;
	}

	size() {
		return this.items.length;
	}

	head() {
		return this.seq;
	}

	firstSeq() {
		return this.items.length ? this.items[0].seq : this.seq + 1;
	}

	clear() {
		this.items = [];
	}
}
