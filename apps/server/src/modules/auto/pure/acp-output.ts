import type { AutoHandover } from "@app/protocol";
import { normalizeHandover } from "./charter.js";

/** Parse the final JSON handover/question block emitted by an ACP executor turn. */

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tryParseObject(text: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(text) as unknown;
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function balancedObjectAt(text: string, start: number): string | null {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}

/**
 * Pick the LAST JSON object from a model reply: valid fenced ```json blocks first, plus top-level `{...}`
 * objects outside them; the candidate with the greatest position wins (agents sometimes narrate before the
 * final JSON handover).
 */
export function extractLastJsonObject(text: string): Record<string, unknown> | null {
	if (!text) return null;
	type Candidate = { at: number; value: Record<string, unknown> };
	const candidates: Candidate[] = [];
	const fencedRanges: Array<[number, number]> = [];
	const fence = /```(?:json)?\s*\r?\n?([\s\S]*?)```/gi;
	for (let match = fence.exec(text); match; match = fence.exec(text)) {
		const start = match.index;
		const end = start + match[0].length;
		fencedRanges.push([start, end]);
		const parsed = tryParseObject((match[1] ?? "").trim());
		if (parsed) candidates.push({ at: start, value: parsed });
	}
	const insideFence = (index: number) => fencedRanges.some(([start, end]) => index >= start && index < end);
	let cursor = 0;
	while (cursor < text.length) {
		const start = text.indexOf("{", cursor);
		if (start < 0) break;
		if (insideFence(start)) {
			const range = fencedRanges.find(([s, e]) => start >= s && start < e);
			cursor = range ? range[1] : start + 1;
			continue;
		}
		const candidate = balancedObjectAt(text, start);
		if (!candidate) {
			cursor = start + 1;
			continue;
		}
		const parsed = tryParseObject(candidate);
		if (parsed) candidates.push({ at: start, value: parsed });
		cursor = start + candidate.length;
	}
	if (candidates.length === 0) return null;
	candidates.sort((a, b) => a.at - b.at);
	return candidates[candidates.length - 1]!.value;
}

export interface AcpExecutorOutput {
	handover: AutoHandover | null;
	/** Raw question object; validated through `parseQuestionDraft` by the session driver. */
	question: Record<string, unknown> | null;
}

export function extractAcpExecutorOutput(text: string): AcpExecutorOutput {
	const obj = extractLastJsonObject(text);
	if (!obj) return { handover: null, question: null };
	const wrapped = obj.handover;
	const rawHandover = isRecord(wrapped) ? wrapped : "status" in obj || "summary" in obj ? obj : null;
	const handover = rawHandover ? normalizeHandover(rawHandover, "executor") : null;
	const question = isRecord(obj.question) ? obj.question : null;
	return { handover, question };
}
