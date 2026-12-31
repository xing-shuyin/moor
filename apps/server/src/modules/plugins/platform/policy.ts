import type { AppDatabase } from "../../../infra/db/database.js";
import type { EventBus } from "../../../infra/events.js";
import type { PolicyRule } from "@app/plugin-sdk";

interface PendingApproval {
	id: string;
	pluginId: string;
	title: string;
	detail?: string;
	resolve: (res: { approved: boolean; reason?: string }) => void;
	timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_SECRET_PATTERNS = [
	/(sk-[A-Za-z0-9_-]{16,})/g,
	/(ghp_[A-Za-z0-9]{20,})/g,
	/(AKIA[0-9A-Z]{16})/g,
	/(Bearer\s+[A-Za-z0-9._-]{16,})/gi,
	/(xox[baprs]-[A-Za-z0-9-]{10,})/g,
];

/**
 * 策略、审批与审计服务（权限 `policy`）：
 * - 按 priority 小者先匹配 allow/deny/ask（带工具名 glob、插件名 glob、参数点路径 glob/正则匹配）；
 * - ask 决策可阻塞工具执行直到前端/HTTP 调用 `resolveApproval` 或超时；
 * - 审计日志写入 SQLite `omni_audit` 并实时脱敏（API Key/Bearer/Token 模式），同时广播到前端 `plugin` 事件频道。
 */
export class PolicyAuditService {
	private readonly rules = new Map<string, PolicyRule[]>();
	private readonly pending = new Map<string, PendingApproval>();
	private seq = 0;

	constructor(private readonly deps: { db: AppDatabase; eventBus: EventBus }) {}

	addRule(pluginId: string, rule: PolicyRule): () => void {
		if (!rule || !["allow", "deny", "ask"].includes(rule.effect)) throw new Error("Policy rule effect must be allow, deny or ask");
		const id = rule.id || `rule_${++this.seq}_${Math.random().toString(36).slice(2, 6)}`;
		const entry: PolicyRule & { _owner: string } = { ...rule, id, priority: rule.priority ?? 100, _owner: pluginId };
		const list = this.rules.get(pluginId) ?? [];
		list.push(entry);
		this.rules.set(pluginId, list);
		return () => {
			const cur = this.rules.get(pluginId);
			if (!cur) return;
			const idx = cur.indexOf(entry);
			if (idx >= 0) cur.splice(idx, 1);
		};
	}

	removeRule(pluginId: string, ruleId: string): void {
		const list = this.rules.get(pluginId);
		if (!list) return;
		this.rules.set(pluginId, list.filter((r) => r.id !== ruleId));
	}

	listRules(pluginId?: string): PolicyRule[] {
		const out: PolicyRule[] = [];
		for (const [owner, list] of this.rules) {
			if (pluginId && owner !== pluginId) continue;
			for (const r of list) {
				const { _owner: _ignored, ...clean } = r as PolicyRule & { _owner?: string };
				void _ignored;
				out.push(clean);
			}
		}
		return out.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
	}

	check(pluginId: string, input: { toolName: string; args: Record<string, unknown>; sessionId?: string }): { decision: "allow" | "deny" | "ask"; reason?: string; matchedRuleId?: string } {
		// 只消费本插件注册的规则（多插件叠加时由各自 autoEnforce 或统一策略中心汇总）
		const candidates = [...(this.rules.get(pluginId) ?? [])].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
		for (const rule of candidates) {
			if (rule.tools && rule.tools.length > 0 && !rule.tools.some((p) => globMatch(p, input.toolName))) continue;
			if (rule.plugins && rule.plugins.length > 0 && !rule.plugins.some((p) => globMatch(p, input.toolName.split("__")[1] ?? ""))) continue;
			if (rule.argsMatch && !Object.entries(rule.argsMatch).every(([path, cond]) => argMatches(input.args, path, cond))) continue;
			return { decision: rule.effect, ...(rule.reason ? { reason: rule.reason } : {}), matchedRuleId: rule.id };
		}
		return { decision: "allow" };
	}

	requestApproval(pluginId: string, input: { title: string; detail?: string; timeoutMs?: number; meta?: Record<string, unknown> }): Promise<{ approved: boolean; reason?: string; id: string }> {
		const id = `pap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
		const timeoutMs = input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : 120_000;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				this.publishApproval(pluginId, { id, status: "timeout", title: input.title });
				resolve({ approved: false, reason: `Approval timed out after ${timeoutMs}ms`, id });
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, {
				id, pluginId, title: input.title, ...(input.detail ? { detail: input.detail } : {}),
				timer,
				resolve: (r) => resolve({ ...r, id }),
			});
			this.publishApproval(pluginId, { id, status: "pending", title: this.redact(input.title), detail: input.detail ? this.redact(input.detail) : undefined, ...(input.meta ? { meta: input.meta } : {}) });
		});
	}

	resolveApproval(id: string, approved: boolean, reason?: string): boolean {
		const rec = this.pending.get(id);
		if (!rec) return false;
		this.pending.delete(id);
		if (rec.timer) clearTimeout(rec.timer);
		this.publishApproval(rec.pluginId, { id, status: approved ? "approved" : "denied", title: rec.title });
		void this.audit(rec.pluginId, "approval.resolved", approved ? "Approval granted" : "Approval denied", { id, approved, ...(reason ? { reason } : {}) });
		rec.resolve({ approved, ...(reason ? { reason } : {}) });
		return true;
	}

	listPendingApprovals(): Array<{ id: string; pluginId: string; title: string; detail?: string }> {
		return [...this.pending.values()].map((p) => ({ id: p.id, pluginId: p.pluginId, title: p.title, ...(p.detail ? { detail: p.detail } : {}) }));
	}

	disposePlugin(pluginId: string): void {
		this.rules.delete(pluginId);
		for (const [id, p] of [...this.pending.entries()]) {
			if (p.pluginId !== pluginId) continue;
			this.pending.delete(id);
			if (p.timer) clearTimeout(p.timer);
			p.resolve({ approved: false, reason: "Plugin disposed" });
		}
	}

	disposeAll(): void {
		this.rules.clear();
		for (const id of [...this.pending.keys()]) {
			const p = this.pending.get(id)!;
			if (p.timer) clearTimeout(p.timer);
			p.resolve({ approved: false, reason: "Server shutting down" });
		}
		this.pending.clear();
	}

	async audit(pluginId: string, kind: string, summary: string, data?: unknown): Promise<void> {
		const cleanSummary = this.redact(summary).slice(0, 1000);
		const cleanData = data !== undefined ? JSON.parse(this.redact(JSON.stringify(data))) : null;
		const res = this.deps.db.prepare("INSERT INTO omni_audit(plugin_id, kind, summary, data_json, created_at) VALUES (?, ?, ?, ?, ?)")
			.run(pluginId, kind.slice(0, 80), cleanSummary, JSON.stringify(cleanData), Date.now());
		this.deps.eventBus.publish({
			channel: "plugin", pluginId, epoch: 0, type: "audit",
			payload: { id: Number(res.lastInsertRowid), kind, summary: cleanSummary, data: cleanData, createdAt: Date.now() },
		});
	}

	queryAudit(pluginId: string, limit = 100): Array<{ id: number; kind: string; summary: string; data: unknown; createdAt: number }> {
		const rows = this.deps.db.prepare("SELECT * FROM omni_audit WHERE plugin_id=? ORDER BY id DESC LIMIT ?").all(pluginId, Math.min(2000, Math.max(1, limit))) as Array<Record<string, unknown>>;
		return rows.map((r) => ({ id: Number(r.id), kind: String(r.kind), summary: String(r.summary), data: r.data_json ? JSON.parse(String(r.data_json)) : null, createdAt: Number(r.created_at) }));
	}

	queryGlobalAudit(limit = 200): Array<{ id: number; pluginId: string; kind: string; summary: string; data: unknown; createdAt: number }> {
		const rows = this.deps.db.prepare("SELECT * FROM omni_audit ORDER BY id DESC LIMIT ?").all(Math.min(5000, Math.max(1, limit))) as Array<Record<string, unknown>>;
		return rows.map((r) => ({ id: Number(r.id), pluginId: String(r.plugin_id), kind: String(r.kind), summary: String(r.summary), data: r.data_json ? JSON.parse(String(r.data_json)) : null, createdAt: Number(r.created_at) }));
	}

	redact(text: string): string {
		let out = String(text ?? "");
		for (const re of DEFAULT_SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
		out = out.replace(/("(?:password|token|secret|apiKey|api_key|authorization)"\s*:\s*")([^"]{4,})(")/gi, "$1[REDACTED]$3");
		return out;
	}

	private publishApproval(pluginId: string, payload: Record<string, unknown>): void {
		this.deps.eventBus.publish({ channel: "plugin", pluginId, epoch: 0, type: "approval", payload });
	}
}

function globMatch(pattern: string, value: string): boolean {
	const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
	return re.test(value);
}

function argMatches(args: Record<string, unknown>, path: string, cond: unknown): boolean {
	let cur: unknown = args;
	for (const seg of path.split(".")) {
		if (!cur || typeof cur !== "object") return false;
		cur = (cur as Record<string, unknown>)[seg];
	}
	const str = typeof cur === "string" ? cur : JSON.stringify(cur ?? "");
	if (cond instanceof RegExp) return cond.test(str);
	const s = String(cond);
	if (s.startsWith("/") && s.lastIndexOf("/") > 0) {
		const lastSlash = s.lastIndexOf("/");
		try { return new RegExp(s.slice(1, lastSlash), s.slice(lastSlash + 1)).test(str); } catch { return false; }
	}
	if (s.includes("*")) return globMatch(s, str);
	return str.includes(s);
}
