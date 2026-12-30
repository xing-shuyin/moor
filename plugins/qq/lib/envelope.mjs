export const MESSAGE_KINDS = Object.freeze(["group", "c2c", "channel", "dm-guild"]);

/**
 * 把 QQ 网关事件归一成对外信封（Webhook 载荷与 /status 最近消息共用同一形状）。
 * raw 保留 QQ 原始 dispatch 载荷，默认不随转发/状态外发（由 includeRaw 控制）。
 */
export function buildEnvelope(event) {
	const target = event?.target || {};
	const author = event?.author || {};
	const attachments = Array.isArray(event?.attachments) ? event.attachments : [];
	const at = Number.isFinite(event?.timestamp) ? event.timestamp : Date.now();
	const msgId = String(target.msgId || event?.id || "");
	return {
		id: String(event?.id || msgId || ""),
		type: String(event?.type || ""),
		kind: String(target.kind || ""),
		text: String(event?.text ?? event?.content ?? ""),
		at,
		author: {
			userOpenid: String(author.userOpenid || ""),
			isBot: Boolean(author.isBot),
		},
		target: {
			kind: String(target.kind || ""),
			targetKey: String(target.targetKey || ""),
			msgId,
			...(target.groupOpenid ? { groupOpenid: String(target.groupOpenid) } : {}),
			...(target.userOpenid ? { userOpenid: String(target.userOpenid) } : {}),
			...(target.channelId ? { channelId: String(target.channelId) } : {}),
			...(target.guildId ? { guildId: String(target.guildId) } : {}),
		},
		attachments,
		raw: event?.raw ?? null,
	};
}

/** 去掉 raw 字段的浅拷贝（日志/状态/默认转发载荷用）。 */
export function stripRaw(envelope) {
	if (!envelope || typeof envelope !== "object") return envelope;
	const { raw: _raw, ...rest } = envelope;
	return rest;
}

/**
 * targetKey（"group:<group_openid>" / "c2c:<user_openid>" / "channel:<channel_id>" / "dm:<channel_id>"）
 * → QqSender 目标对象。无法识别返回 null。
 */
export function targetFromKey(targetKey) {
	const s = String(targetKey ?? "").trim();
	const idx = s.indexOf(":");
	if (idx <= 0) return null;
	const kind = s.slice(0, idx).toLowerCase();
	const id = s.slice(idx + 1).trim();
	if (!id) return null;
	if (kind === "group") return { kind: "group", groupOpenid: id };
	if (kind === "c2c") return { kind: "c2c", userOpenid: id };
	if (kind === "channel" || kind === "dm") return { kind, channelId: id };
	return null;
}
