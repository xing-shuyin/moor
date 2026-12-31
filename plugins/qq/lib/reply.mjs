import { uploadQqMedia, sendQqMediaMessage, mediaScopePath } from "./media.mjs";
import { chunkMarkdownText, safeSliceIndex } from "./markdown-chunks.mjs";
import { createQqTranslator } from "./i18n.mjs";

export function classifyQqDeliveryError(err) {
	const status = Number(err?.status || 0);
	const code = Number(err?.code || err?.body?.code || 0);
	const msg = String(err?.message || "");
	if (status === 401) return "auth";
	if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) return "fatal";
	// QQ 被动回复 5 分钟过期、msg_seq 重复/超限、频控均尝试改发主动消息
	if (status === 400 || status === 403 || status === 429 || [112, 304007, 304044, 304016].includes(code)) {
		return "expired";
	}
	if (/expired|被动|msg_seq|频控|rate limit/i.test(msg)) return "expired";
	return "other";
}

/** 负责 msg_seq 递增、被动回复过期降级主动消息、长文本分块。 */
export class QqSender {
	constructor({ client, log = () => {} }) {
		this.client = client;
		this.log = log;
		this.replySeqByMsgId = new Map();
		this.sentCount = 0;
		this.lastOutboundAt = null;
	}

	nextMsgSeq(target, explicitSeq) {
		if (explicitSeq !== undefined && explicitSeq !== null) return explicitSeq;
		const msgId = String(target?.msgId || "").trim();
		if (!msgId) return undefined;
		const next = (this.replySeqByMsgId.get(msgId) || 0) + 1;
		this.replySeqByMsgId.delete(msgId);
		this.replySeqByMsgId.set(msgId, next);
		while (this.replySeqByMsgId.size > 500) this.replySeqByMsgId.delete(this.replySeqByMsgId.keys().next().value);
		return next;
	}

	scopeOf(target) {
		if (target?.groupOpenid) return { type: "group", openid: target.groupOpenid };
		if (target?.userOpenid) return { type: "user", openid: target.userOpenid };
		return null;
	}

	apiPathFor(target) {
		if (target?.channelId) return `/channels/${encodeURIComponent(target.channelId)}/messages`;
		const scope = this.scopeOf(target);
		if (scope) return `${mediaScopePath(scope)}/messages`;
		throw new Error("无效的 QQ 回复目标（缺少 groupOpenid / userOpenid / channelId）");
	}

	async sendRaw(target, payload) {
		const path = this.apiPathFor(target);
		try {
			const result = await this.client.api("POST", path, payload);
			this.sentCount += 1;
			this.lastOutboundAt = Date.now();
			return result;
		} catch (err) {
			if (classifyQqDeliveryError(err) === "expired" && payload.msg_id) {
				this.log("info", "QQ 被动回复窗口/seq 不可用，降级为主动消息重发");
				try {
					const active = { content: payload.content, msg_type: 0 };
					const result = await this.client.api("POST", path, active);
					this.sentCount += 1;
					this.lastOutboundAt = Date.now();
					return result;
				} catch (fallbackErr) {
					this.log("warn", `QQ 主动消息降级发送失败：${fallbackErr.message}`);
					throw fallbackErr;
				}
			}
			throw err;
		}
	}

	async sendText(target, text, { maxChars = 3800, maxChunks = 6, locale } = {}) {
		const tr = createQqTranslator(locale || (this.locale ? this.locale() : "zh-CN"));
		const chunks = chunkMarkdownText(text, { maxChars, maxChunks, omittedSuffix: tr.t("qq.truncated") });
		const results = [];
		for (const chunk of chunks) {
			const msgSeq = this.nextMsgSeq(target);
			const payload = { content: chunk, msg_type: 0 };
			if (msgSeq !== undefined) payload.msg_seq = msgSeq;
			if (target?.msgId) payload.msg_id = target.msgId;
			results.push(await this.sendRaw(target, payload));
		}
		return { chunks: chunks.length, results };
	}

	async sendFile(target, { url, buffer, fileName = "file", kind = "file", content = "" } = {}) {
		const scope = this.scopeOf(target);
		if (!scope) throw new Error("当前仅支持向 QQ 群（group）或单聊（user）发送富媒体文件");
		const fileInfo = await uploadQqMedia({
			api: (method, path, body) => this.client.api(method, path, body),
			scope,
			source: url ? { url } : { buffer },
			fileName,
			kind,
		});
		const msgSeq = this.nextMsgSeq(target);
		const result = await sendQqMediaMessage({
			api: (method, path, body) => this.client.api(method, path, body),
			scope,
			fileInfo,
			msgId: target?.msgId || "",
			msgSeq,
			content,
		});
		this.sentCount += 1;
		this.lastOutboundAt = Date.now();
		return result;
	}
}

export { safeSliceIndex };
