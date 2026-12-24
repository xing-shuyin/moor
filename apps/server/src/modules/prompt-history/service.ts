import type { PromptHistoryAppendInput, PromptHistoryEntry, PromptHistoryRange, PromptHistoryRef } from "@app/protocol";
import type { AppDatabase } from "../../infra/db/database.js";
import { newId } from "../../infra/ids.js";

export const PROMPT_HISTORY_MAX = 100;
const PROMPT_HISTORY_TEXT_MAX = 100_000;
const REF_KINDS: ReadonlySet<string> = new Set(["file", "dir", "lines", "conversation", "other"]);

function historyKey(workspaceId?: string): string {
	return workspaceId?.trim() || "global";
}

function normalizeRanges(raw: unknown): PromptHistoryRange[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: PromptHistoryRange[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Partial<PromptHistoryRange>;
		const start = typeof r.start === "number" && Number.isFinite(r.start) ? Math.max(1, Math.floor(r.start)) : NaN;
		const end = typeof r.end === "number" && Number.isFinite(r.end) ? Math.max(1, Math.floor(r.end)) : NaN;
		if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
		out.push({ start: Math.min(start, end), end: Math.max(start, end) });
	}
	return out.length > 0 ? out : undefined;
}

function normalizeHistoryRef(raw: unknown): PromptHistoryRef | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	if (typeof o.kind !== "string" || !REF_KINDS.has(o.kind)) return null;
	const kind = o.kind as PromptHistoryRef["kind"];
	const path = typeof o.path === "string" ? o.path.slice(0, 4000) : "";
	if (!path && kind !== "other") return null;
	const label = typeof o.label === "string" && o.label.trim() ? o.label.trim().slice(0, 500) : path || "引用";
	const ranges = kind === "lines" ? normalizeRanges(o.ranges) : undefined;
	return {
		id: typeof o.id === "string" && o.id ? o.id.slice(0, 200) : newId("ref"),
		kind,
		path,
		label,
		...(ranges ? { ranges } : {}),
	};
}

export function normalizePromptHistory(raw: unknown): PromptHistoryEntry[] {
	if (!Array.isArray(raw)) return [];
	const out: PromptHistoryEntry[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const o = item as Record<string, unknown>;
		if (typeof o.text !== "string") continue;
		const text = o.text.trim().slice(0, PROMPT_HISTORY_TEXT_MAX);
		if (!text) continue;
		const refs: PromptHistoryRef[] = [];
		if (Array.isArray(o.refs)) {
			for (const rawRef of o.refs) {
				const ref = normalizeHistoryRef(rawRef);
				if (ref) refs.push(ref);
			}
		}
		const ts = typeof o.ts === "number" && Number.isFinite(o.ts) ? o.ts : 0;
		out.push({ text, refs, ts });
	}
	return out;
}

function refsSignature(refs: readonly PromptHistoryRef[]): string {
	return refs
		.map((ref) => `${ref.kind}|${ref.path}|${(ref.ranges ?? []).map((r) => `${r.start}-${r.end}`).join(",")}`)
		.join(";");
}

/** Append one entry unless it repeats the last one (same text and same references); cap to `max`. */
export function appendPromptHistory(
	history: readonly PromptHistoryEntry[],
	text: string,
	refs: readonly unknown[],
	max: number = PROMPT_HISTORY_MAX,
	now: number = Date.now(),
): PromptHistoryEntry[] {
	const cleanText = text.trim().slice(0, PROMPT_HISTORY_TEXT_MAX);
	if (!cleanText) return [...history];
	const cleanRefs: PromptHistoryRef[] = [];
	for (const rawRef of refs) {
		const ref = normalizeHistoryRef(rawRef);
		if (ref) cleanRefs.push(ref);
	}
	const last = history[history.length - 1];
	if (last && last.text === cleanText && refsSignature(last.refs) === refsSignature(cleanRefs)) return [...history];
	const next: PromptHistoryEntry[] = [...history, { text: cleanText, refs: cleanRefs, ts: now }];
	const limit = Math.max(1, Math.floor(max));
	return next.length > limit ? next.slice(next.length - limit) : next;
}

/** Workspace-scoped submitted composer history persisted in SQLite (`prompt_history` table). */
export class PromptHistoryService {
	constructor(private readonly db: AppDatabase) {}

	async get(workspaceId?: string): Promise<PromptHistoryEntry[]> {
		const key = historyKey(workspaceId);
		const rows = this.db
			.prepare("SELECT text, refs_json, ts FROM prompt_history WHERE workspace_key = ? ORDER BY seq ASC")
			.all(key) as Array<{ text: string; refs_json: string; ts: number }>;
		const raw = rows.map((row) => {
			let refs: unknown = [];
			try {
				refs = JSON.parse(row.refs_json) as unknown;
			} catch {}
			return { text: row.text, refs: Array.isArray(refs) ? refs : [], ts: Number(row.ts ?? 0) };
		});
		return normalizePromptHistory(raw);
	}

	async append(input: PromptHistoryAppendInput): Promise<PromptHistoryEntry[]> {
		const key = historyKey(input.workspaceId);
		const current = await this.get(input.workspaceId);
		const next = appendPromptHistory(current, input.text, input.refs ?? []);
		const last = next[next.length - 1];
		if (!last) return current;
		if (next.length === current.length) {
			const prevLast = current[current.length - 1];
			if (prevLast && prevLast.text === last.text && prevLast.ts === last.ts) return current;
		}
		const now = Date.now();
		const entry = { ...last, ts: last.ts || now };
		this.db.transaction(() => {
			const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM prompt_history WHERE workspace_key = ?").get(key) as { maxSeq?: number };
			const seq = Number(row?.maxSeq ?? 0) + 1;
			this.db
				.prepare("INSERT INTO prompt_history(workspace_key, seq, text, refs_json, ts) VALUES (?, ?, ?, ?, ?)")
				.run(key, seq, entry.text, JSON.stringify(entry.refs), entry.ts);
			this.db
				.prepare(
					"DELETE FROM prompt_history WHERE workspace_key = ? AND seq NOT IN (SELECT seq FROM prompt_history WHERE workspace_key = ? ORDER BY seq DESC LIMIT ?)",
				)
				.run(key, key, PROMPT_HISTORY_MAX);
		});
		return this.get(input.workspaceId);
	}

	async clear(workspaceId?: string): Promise<void> {
		this.db.prepare("DELETE FROM prompt_history WHERE workspace_key = ?").run(historyKey(workspaceId));
	}
}
