export const QQ_INTENTS = Object.freeze({
	GUILDS: 1 << 0,
	GUILD_MEMBERS: 1 << 1,
	GUILD_MESSAGES: 1 << 9,
	GUILD_MESSAGE_REACTIONS: 1 << 10,
	DIRECT_MESSAGE: 1 << 12,
	INTERACTION: 1 << 26,
	MESSAGE_AUDIT: 1 << 27,
	FORUMS_EVENT: 1 << 28,
	AUDIO_OR_LIVE_CHANNEL_MEMBER: 1 << 29,
	OPEN_FORUM_EVENT: 1 << 30,
	GROUP_AND_C2C_EVENT: 1 << 25,
});

export const DEFAULT_QQ_INTENTS = QQ_INTENTS.GROUP_AND_C2C_EVENT;

export const DEFAULT_CONFIG = Object.freeze({
	appId: "",
	appSecret: "",
	sandbox: false,
	enabled: true,
	intents: DEFAULT_QQ_INTENTS,
	maxChunkChars: 3800,
	maxChunks: 6,
	maxInbox: 200,
	webhookTimeoutMs: 10000,
	webhookRetries: 2,
});

function intInRange(value, fallback, min, max) {
	const n = Math.floor(Number(value));
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, n));
}

export function normalizeConfig(raw = {}) {
	const src = raw && typeof raw === "object" ? raw : {};
	return {
		...DEFAULT_CONFIG,
		appId: String(src.appId ?? "").trim(),
		appSecret: String(src.appSecret ?? "").trim(),
		sandbox: Boolean(src.sandbox),
		enabled: src.enabled !== false,
		intents: Number.isFinite(Number(src.intents)) ? Number(src.intents) >>> 0 : DEFAULT_QQ_INTENTS,
		maxChunkChars: intInRange(src.maxChunkChars ?? DEFAULT_CONFIG.maxChunkChars, DEFAULT_CONFIG.maxChunkChars, 200, 6000),
		maxChunks: intInRange(src.maxChunks ?? DEFAULT_CONFIG.maxChunks, DEFAULT_CONFIG.maxChunks, 1, 20),
		maxInbox: intInRange(src.maxInbox ?? DEFAULT_CONFIG.maxInbox, DEFAULT_CONFIG.maxInbox, 10, 5000),
		webhookTimeoutMs: intInRange(src.webhookTimeoutMs ?? DEFAULT_CONFIG.webhookTimeoutMs, DEFAULT_CONFIG.webhookTimeoutMs, 1000, 60000),
		webhookRetries: intInRange(src.webhookRetries ?? DEFAULT_CONFIG.webhookRetries, DEFAULT_CONFIG.webhookRetries, 0, 5),
	};
}

export function publicConfig(cfg) {
	const { appSecret, ...rest } = cfg;
	return {
		...rest,
		appSecretSet: Boolean(appSecret),
		appSecretPreview: appSecret ? `${appSecret.slice(0, 2)}${"*".repeat(6)}${appSecret.slice(-2)}` : "",
	};
}
