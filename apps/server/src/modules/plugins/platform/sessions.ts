import type { EventBus } from "../../../infra/events.js";
import type { ChatRuntime, TurnOutcome } from "../../chat/runtime.js";
import type { ConversationsService } from "../../conversations/service.js";
import type { WorkspaceService } from "../../workspaces/service.js";
import type { PluginSessionHandle, PluginTurnResult } from "@app/plugin-sdk";

/**
 * 正式会话驱动 API（权限 `sessions`）：
 * 桥接宿主 `ConversationsService` + `ChatRuntime`，提供 create/submit/steer/cancel/wait/history/delete。
 * 等待全部事件驱动（订阅宿主 EventBus 的 chat turn_end + abort 信号），不 sleep 轮询。
 */
export class SessionDriver {
	private readonly turnSeq = new Map<string, number>();
	private readonly unsub: () => void;

	constructor(
		private readonly deps: {
			chat: ChatRuntime;
			conversations: ConversationsService;
			workspaces: WorkspaceService;
			eventBus: EventBus;
		},
	) {
		this.unsub = deps.eventBus.subscribe((ev) => {
			if (ev.channel !== "chat" || (ev as { type?: string }).type !== "turn_end") return;
			const cid = (ev as { conversationId?: string }).conversationId;
			if (cid) this.turnSeq.set(cid, (this.turnSeq.get(cid) ?? 0) + 1);
		});
	}

	dispose(): void {
		this.unsub();
		this.turnSeq.clear();
	}

	async create(ownerPluginId: string, opts: { title?: string; workspaceId?: string; model?: string; permission?: "full" | "workspace" | "readonly"; extraSystemPrompt?: string } = {}): Promise<PluginSessionHandle> {
		let workspaceId = opts.workspaceId;
		if (!workspaceId) {
			const list = await this.deps.workspaces.list();
			workspaceId = list[0]?.id;
		}
		if (!workspaceId) throw new Error("No workspace available to create a session");
		const conv = await this.deps.conversations.create({
			workspaceId,
			title: (opts.title ?? `Plugin ${ownerPluginId} session`).slice(0, 200),
			...(opts.model ? { model: opts.model } : {}),
			...(opts.permission ? { permission: opts.permission } : {}),
			extraSystemPrompt: opts.extraSystemPrompt ?? `[Plugin session driven by "${ownerPluginId}"]`,
		});
		return this.toHandle(conv);
	}

	async get(conversationId: string): Promise<PluginSessionHandle | undefined> {
		try {
			const conv = await this.deps.conversations.get(conversationId);
			return this.toHandle(conv);
		} catch {
			return undefined;
		}
	}

	async list(opts: { workspaceId?: string; limit?: number } = {}): Promise<PluginSessionHandle[]> {
		const rows = await this.deps.conversations.list({ ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}), kind: "main" });
		return rows.slice(0, Math.max(1, Math.min(opts.limit ?? 50, 500))).map((r) => ({ id: r.id, title: r.title, workspaceId: r.workspaceId }));
	}

	async submit(
		conversationId: string,
		text: string,
		opts: { model?: string; delivery?: "steer" | "queue"; timeoutMs?: number; signal?: AbortSignal; wait?: boolean } = {},
	): Promise<PluginTurnResult | { accepted: true; delivery?: string }> {
		if (!text || !text.trim()) throw new Error("submit text must be non-empty");
		const shouldWait = opts.wait ?? true;
		if (!shouldWait) {
			await this.deps.chat.startTurn(conversationId, {
				text,
				...(opts.model ? { model: opts.model } : {}),
				...(opts.delivery ? { delivery: opts.delivery } : {}),
			});
			return { accepted: true, ...(opts.delivery ? { delivery: opts.delivery } : {}) };
		}

		const timeoutMs = opts.timeoutMs ?? 180_000;
		if (this.deps.chat.isBusy(conversationId)) {
			const baseline = this.turnSeq.get(conversationId) ?? 0;
			const delivery = opts.delivery ?? "steer";
			const accepted = await this.deps.chat.startTurn(conversationId, {
				text,
				...(opts.model ? { model: opts.model } : {}),
				delivery,
			});
			const out = await this.waitForNextTurn(conversationId, baseline, timeoutMs, opts.signal);
			return { ...out, delivery: (accepted as { delivery?: string }).delivery ?? delivery } as PluginTurnResult;
		}
		const startedAt = Date.now();
		const outcome = await this.withTimeout(
			this.deps.chat.runTurn(conversationId, { text, ...(opts.model ? { model: opts.model } : {}) }),
			conversationId,
			timeoutMs,
			opts.signal,
		);
		return this.toTurnResult(conversationId, outcome, Date.now() - startedAt);
	}

	private withTimeout(work: Promise<TurnOutcome>, conversationId: string, timeoutMs: number, signal?: AbortSignal): Promise<TurnOutcome> {
		return new Promise<TurnOutcome>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const cleanup = () => {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				this.deps.chat.abort(conversationId);
				cleanup();
				resolve({ conversationId, finalText: "", error: "Aborted" });
			};
			if (signal?.aborted) return onAbort();
			signal?.addEventListener("abort", onAbort, { once: true });
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					this.deps.chat.abort(conversationId);
					cleanup();
					resolve({ conversationId, finalText: "", error: `Session turn timed out after ${timeoutMs}ms` });
				}, timeoutMs);
				timer.unref?.();
			}
			work.then((v) => { cleanup(); resolve(v); }, (e) => {
				cleanup();
				resolve({ conversationId, finalText: "", error: e instanceof Error ? e.message : String(e) });
			});
		});
	}

	private waitForNextTurn(conversationId: string, baseline: number, timeoutMs: number, signal?: AbortSignal): Promise<PluginTurnResult> {
		return new Promise<PluginTurnResult>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let unsub: (() => void) | null = null;
			const finish = (res: PluginTurnResult) => {
				unsub?.();
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(res);
			};
			const onAbort = () => { this.deps.chat.abort(conversationId); finish({ conversationId, finalText: "", aborted: true }); };
			unsub = this.deps.eventBus.subscribe((ev) => {
				if (ev.channel !== "chat" || (ev as { conversationId?: string }).conversationId !== conversationId) return;
				if ((ev as { type?: string }).type !== "turn_end") return;
				if ((this.turnSeq.get(conversationId) ?? 0) <= baseline) return;
				const e = ev as { error?: string; aborted?: boolean };
				finish({
					conversationId,
					finalText: this.lastAssistantText(conversationId),
					...(e.error ? { error: e.error } : {}),
					...(e.aborted ? { aborted: true } : {}),
				});
			});
			if (optsSignalAborted(signal)) onAbort();
			signal?.addEventListener("abort", onAbort, { once: true });
			if (timeoutMs > 0) timer = setTimeout(() => finish({ conversationId, finalText: "", error: "Session wait timed out" }), timeoutMs);
		});
	}

	private lastAssistantText(conversationId: string): string {
		try {
			const recent = this.deps.conversations.getRecentMessages(conversationId, 6);
			const lastAssistant = [...recent].reverse().find((m) => m.role === "assistant");
			if (!lastAssistant) return "";
			if (typeof lastAssistant.content === "string") return lastAssistant.content;
			return lastAssistant.content
				.map((b) => (b.type === "text" && "text" in b && typeof b.text === "string" ? b.text : ""))
				.join("");
		} catch {
			return "";
		}
	}

	private toTurnResult(conversationId: string, outcome: TurnOutcome, durationMs: number): PluginTurnResult {
		return {
			conversationId,
			finalText: outcome.finalText || this.lastAssistantText(conversationId),
			...(outcome.error ? { error: outcome.error } : {}),
			durationMs,
		};
	}

	async steer(conversationId: string, text: string): Promise<{ ok: boolean }> {
		await this.deps.chat.startTurn(conversationId, { text, delivery: "steer" });
		return { ok: true };
	}

	async cancel(conversationId: string): Promise<{ ok: boolean }> {
		return this.deps.chat.abort(conversationId);
	}

	async wait(conversationId: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<PluginTurnResult> {
		return this.waitForNextTurn(conversationId, this.turnSeq.get(conversationId) ?? 0, opts.timeoutMs ?? 180_000, opts.signal);
	}

	async history(conversationId: string, limit = 50): Promise<unknown[]> {
		await this.deps.conversations.get(conversationId);
		return this.deps.conversations.getRecentMessages(conversationId, Math.max(1, Math.min(limit, 500)));
	}

	async delete(conversationId: string): Promise<{ ok: boolean }> {
		this.deps.chat.abort(conversationId);
		await this.deps.conversations.remove(conversationId);
		return { ok: true };
	}

	private toHandle(conv: { id: string; title?: string; workspaceId?: string }): PluginSessionHandle {
		return { id: conv.id, ...(conv.title ? { title: conv.title } : {}), ...(conv.workspaceId ? { workspaceId: conv.workspaceId } : {}) };
	}
}

function optsSignalAborted(signal?: AbortSignal): boolean {
	return Boolean(signal?.aborted);
}
