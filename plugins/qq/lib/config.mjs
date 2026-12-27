import { randomBytes } from "node:crypto";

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

export const DEFAULT_QQ_INTENTS =
	QQ_INTENTS.GROUP_AND_C2C_EVENT;

export const DEFAULT_CONFIG = Object.freeze({
	appId: "",
	appSecret: "",
	sandbox: false,
	enabled: true,
	groupPolicy: "open",
	groupAllowlist: [],
	groupDenylist: [],
	dmPolicy: "open",
	dmAllowlist: [],
	intents: DEFAULT_QQ_INTENTS,
	sessionScope: "chat",
	commandPrefix: "!",
	showTypingHint: true,
	ackMessage: "",
	workspacePath: "",
	maxChunkChars: 3800,
	maxChunks: 6,
	inboundMedia: true,
	inboundMediaMaxBytes: 25 * 1024 * 1024,
	httpBaseUrl: "",
	hookSecret: "",
});

function cleanList(value) {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.map((v) => String(v ?? "").trim()).filter(Boolean))];
}

export function normalizeConfig(raw = {}) {
	const src = raw && typeof raw === "object" ? raw : {};
	const groupPolicy = ["open", "allowlist", "denylist", "disabled"].includes(src.groupPolicy) ? src.groupPolicy : DEFAULT_CONFIG.groupPolicy;
	const dmPolicy = ["open", "allowlist", "disabled"].includes(src.dmPolicy) ? src.dmPolicy : DEFAULT_CONFIG.dmPolicy;
	const sessionScope = ["chat", "sender", "channel"].includes(src.sessionScope) ? src.sessionScope : DEFAULT_CONFIG.sessionScope;
	const port = Number(process.env.PORT) || 8787;
	const host = process.env.HOST || "127.0.0.1";
	const defaultBase = `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`;
	return {
		...DEFAULT_CONFIG,
		appId: String(src.appId ?? "").trim(),
		appSecret: String(src.appSecret ?? "").trim(),
		sandbox: Boolean(src.sandbox),
		enabled: src.enabled !== false,
		groupPolicy,
		groupAllowlist: cleanList(src.groupAllowlist),
		groupDenylist: cleanList(src.groupDenylist),
		dmPolicy,
		dmAllowlist: cleanList(src.dmAllowlist),
		intents: Number.isFinite(Number(src.intents)) ? Number(src.intents) >>> 0 : DEFAULT_QQ_INTENTS,
		sessionScope,
		commandPrefix: typeof src.commandPrefix === "string" ? src.commandPrefix.slice(0, 10) : DEFAULT_CONFIG.commandPrefix,
		showTypingHint: src.showTypingHint !== false,
		ackMessage: String(src.ackMessage ?? "").slice(0, 200),
		workspacePath: String(src.workspacePath ?? "").trim(),
		maxChunkChars: Math.max(200, Math.min(6000, Math.floor(Number(src.maxChunkChars) || DEFAULT_CONFIG.maxChunkChars))),
		maxChunks: Math.max(1, Math.min(20, Math.floor(Number(src.maxChunks) || DEFAULT_CONFIG.maxChunks))),
		inboundMedia: src.inboundMedia !== false,
		inboundMediaMaxBytes: Math.max(1024 * 1024, Number(src.inboundMediaMaxBytes) || DEFAULT_CONFIG.inboundMediaMaxBytes),
		httpBaseUrl: String(src.httpBaseUrl ?? "").trim().replace(/\/+$/, "") || defaultBase,
		hookSecret: String(src.hookSecret ?? "").trim() || randomBytes(24).toString("hex"),
	};
}

export function publicConfig(cfg) {
	const { appSecret, hookSecret, ...rest } = cfg;
	return {
		...rest,
		appSecretSet: Boolean(appSecret),
		appSecretPreview: appSecret ? `${appSecret.slice(0, 2)}${"*".repeat(6)}${appSecret.slice(-2)}` : "",
	};
}

export function isGroupAllowed(cfg, groupOpenid) {
	const id = String(groupOpenid ?? "").trim();
	if (cfg.groupPolicy === "disabled") return false;
	if (cfg.groupPolicy === "allowlist") return cfg.groupAllowlist.includes(id);
	if (cfg.groupPolicy === "denylist") return !cfg.groupDenylist.includes(id);
	return true;
}

export function isDmAllowed(cfg, userOpenid) {
	const id = String(userOpenid ?? "").trim();
	if (cfg.dmPolicy === "disabled") return false;
	if (cfg.dmPolicy === "allowlist") return cfg.dmAllowlist.includes(id);
	return true;
}
