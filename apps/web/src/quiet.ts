import { storageKey } from "./app-identity";
import type { ChatMessage } from "@app/protocol";

/**
 * Quiet mode (安静模式): pure folding rules. Per turn keep only the final assistant reply with text
 * (plus errors and user messages); everything else — intermediate tool steps, thinking, tool results —
 * is folded into a single "已隐藏 N 条中间过程" row (style = "fold") or an invisible gap (style = "zero").
 */
export type QuietStyle = "fold" | "zero";

export interface QuietSettings {
	enabled: boolean;
	style: QuietStyle;
}

export const DEFAULT_QUIET_SETTINGS: QuietSettings = { enabled: false, style: "fold" };
const STORAGE_KEY = storageKey("quiet");

export function loadQuietSettings(): QuietSettings {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return { ...DEFAULT_QUIET_SETTINGS };
		const parsed = JSON.parse(raw) as Partial<QuietSettings>;
		return {
			enabled: parsed.enabled === true,
			style: parsed.style === "zero" ? "zero" : "fold",
		};
	} catch {
		return { ...DEFAULT_QUIET_SETTINGS };
	}
}

export function saveQuietSettings(settings: QuietSettings): void {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
	} catch {}
}

export interface MessageEntryRef {
	id: string;
	message: ChatMessage;
	/** Monotonic transcript sequence number (present on persisted server entries). */
	seq?: number;
	/** Client-only stable render key (see `MessageEntry.stableKey`); falls back to `id`. */
	stableKey?: string;
}

/** Stable React/block key for an entry (persisted replacement keeps the optimistic/live key). */
export function entryKey(entry: { id: string; stableKey?: string }): string {
	return entry.stableKey ?? entry.id;
}

export type QuietDisplayItem =
	| { kind: "entry"; entry: MessageEntryRef }
	| { kind: "fold"; id: string; entries: MessageEntryRef[] };

function textOf(message: ChatMessage): string {
	if (message.role === "user") {
		if (typeof message.content === "string") return message.content;
		return message.content
			.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
			.map((b) => b.text)
			.filter((text) => !/^\s*<(?:vision-bridge|file\s|image\s|attachment\s)/.test(text))
			.join("\n");
	}
	if (message.role === "assistant") {
		return message.content
			.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
			.map((b) => b.text)
			.join("");
	}
	return "";
}

function isTurnBoundary(entry: MessageEntryRef): boolean {
	return entry.message.role === "user" && textOf(entry.message).trim().length > 0;
}

function keepEntry(entry: MessageEntryRef, lastTextAssistantIndex: number, index: number): boolean {
	const m = entry.message;
	if (m.role === "user") return true;
	if (m.role === "assistant") {
		if (index === lastTextAssistantIndex) return true;
		if (m.stopReason === "error" || Boolean(m.errorMessage)) return true;
		return false;
	}
	// tool results are always internal activity
	return false;
}

function foldTurn(entries: MessageEntryRef[], out: QuietDisplayItem[]): void {
	if (entries.length === 0) return;
	let lastTextAssistantIndex = -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		const m = entries[i]!.message;
		if (m.role === "assistant" && textOf(m).trim().length > 0) {
			lastTextAssistantIndex = i;
			break;
		}
	}

	const before: QuietDisplayItem[] = [];
	let pending: MessageEntryRef[] = [];
	let foldIndex = -1;
	let insertAfterBoundaryAt = before.length;
	let sawBoundary = false;

	const flushPending = () => {
		if (pending.length === 0) return;
		// Key fold by the LAST hidden entry: prepending older entries of the same turn extends the fold
		// backwards while keeping the fold row's React key stable (avoids remounting the row under the
		// reader and losing the scroll anchor).
		// Key by the FIRST hidden entry: appending later intermediate steps to the same turn extends the
		// fold at the end while keeping the row's React key stable; prepending full turns never merges
		// into an existing fold because server pages are aligned to user-message turn boundaries.
		before.push({ kind: "fold", id: `quiet-${entryKey(pending[0]!)}`, entries: pending });
		foldIndex = before.length - 1;
		pending = [];
	};

	entries.forEach((entry, index) => {
		if (keepEntry(entry, lastTextAssistantIndex, index)) {
			flushPending();
			before.push({ kind: "entry", entry });
			if (!sawBoundary && isTurnBoundary(entry)) {
				insertAfterBoundaryAt = before.length;
				sawBoundary = true;
			}
		} else {
			pending.push(entry);
		}
	});

	// Trailing internal activity must not land after the final reply: merge it into the existing fold row,
	// or place it right after the user message when the turn only had "reply + trailing activity".
	if (pending.length > 0) {
		const existing = foldIndex >= 0 ? before[foldIndex] : null;
		if (existing && existing.kind === "fold") {
			existing.entries.push(...pending);
		} else {
			before.splice(insertAfterBoundaryAt, 0, { kind: "fold", id: `quiet-${entryKey(pending[0]!)}`, entries: pending });
		}
		pending = [];
	}
	out.push(...before);
}

export function foldQuiet(entries: readonly MessageEntryRef[]): QuietDisplayItem[] {
	const out: QuietDisplayItem[] = [];
	let turn: MessageEntryRef[] = [];
	for (const entry of entries) {
		if (turn.length > 0 && isTurnBoundary(entry)) {
			foldTurn(turn, out);
			turn = [];
		}
		turn.push(entry);
	}
	foldTurn(turn, out);
	return out;
}

export interface QuietFoldSummary {
	total: number;
	thinking: number;
	tools: number;
	results: number;
	actions: string[];
}

/** Summarize what is hidden inside a fold (message count, thinking blocks, tool calls, unique action names). */
export function summarizeFold(entries: readonly MessageEntryRef[]): QuietFoldSummary {
	const summary: QuietFoldSummary = { total: entries.length, thinking: 0, tools: 0, results: 0, actions: [] };
	const seen = new Set<string>();
	for (const entry of entries) {
		const m = entry.message;
		if (m.role === "assistant") {
			for (const block of m.content) {
				if (block.type === "thinking") summary.thinking++;
				else if (block.type === "tool_call") {
					summary.tools++;
					if (block.name && !seen.has(block.name)) {
						seen.add(block.name);
						summary.actions.push(block.name);
					}
				}
			}
		} else if (m.role === "tool_result") {
			summary.results++;
			if (m.toolName && !seen.has(m.toolName)) {
				seen.add(m.toolName);
				summary.actions.push(m.toolName);
			}
		}
	}
	return summary;
}

/** Plain-text extraction used by copy actions. */
export function plainTextOfMessage(message: ChatMessage): string {
	if (message.role === "tool_result") {
		return message.content
			.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
			.map((b) => b.text)
			.join("\n");
	}
	return textOf(message);
}
