import { buildEnvelope } from "./envelope.mjs";
import { Inbox } from "./inbox.mjs";

/** 入站消息管线：构信封 → 入收件箱（分配 seq）→ 统计 → 触发 Webhook 转发。 */
export class MessageService {
	constructor({ inbox = new Inbox(), dispatcher = null, log = () => {} } = {}) {
		this.inbox = inbox;
		this.dispatcher = dispatcher;
		this.log = log;
		this.receivedCount = 0;
		this.lastInboundAt = null;
	}

	ingest(event) {
		const record = this.inbox.push(buildEnvelope(event));
		this.receivedCount += 1;
		this.lastInboundAt = Date.now();
		try {
			this.dispatcher?.forward(record);
		} catch (err) {
			this.log("warn", `Webhook 转发调度失败：${err?.message || err}`);
		}
		return record;
	}

	stats() {
		return {
			receivedCount: this.receivedCount,
			lastInboundAt: this.lastInboundAt,
			inboxSize: this.inbox.size(),
			headSeq: this.inbox.head(),
			firstSeq: this.inbox.firstSeq(),
		};
	}
}
