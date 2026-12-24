import { createReadStream, statSync } from "node:fs";
import { createInterface } from "node:readline";

/** Single-transcript read limit: beyond this a file is considered unsafe to import and skipped. */
export const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

export interface JsonlReadOptions {
	/** Byte limit, defaults to {@link MAX_TRANSCRIPT_BYTES}. */
	maxBytes?: number;
	/** Stop reading early: return `false` from the callback. */
	stopAfter?: number;
}

export function fileSize(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/**
 * Stream a JSONL file line by line; corrupt lines (external transcripts may have half-written tails)
 * are skipped silently. This is the single entry point for reading external transcripts.
 */
export async function readJsonl(
	file: string,
	onValue: (value: Record<string, unknown>, line: string) => boolean | void,
	opts: JsonlReadOptions = {},
): Promise<void> {
	const maxBytes = opts.maxBytes ?? MAX_TRANSCRIPT_BYTES;
	let read = 0;
	const stream = createReadStream(file, { encoding: "utf8" });
	const rl = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			read += Buffer.byteLength(line) + 1;
			if (read > maxBytes) break;
			const trimmed = line.trim();
			if (!trimmed) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				continue;
			}
			if (!parsed || typeof parsed !== "object") continue;
			if (onValue(parsed as Record<string, unknown>, trimmed) === false) break;
		}
	} finally {
		rl.close();
		stream.destroy();
	}
}

/** Read only the first `maxLines` lines (list scan; avoids parsing a whole transcript). */
export async function peekJsonl(file: string, maxLines = 40): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	await readJsonl(
		file,
		(value) => {
			out.push(value);
			return out.length < maxLines;
		},
		{ maxBytes: 2 * 1024 * 1024 },
	);
	return out;
}

export function pathKind(path: string): "dir" | "file" | "none" {
	try {
		const info = statSync(path);
		if (info.isDirectory()) return "dir";
		return info.isFile() ? "file" : "none";
	} catch {
		return "none";
	}
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** Millisecond timestamp normalisation: accepts numbers, ISO strings, `2026-11-26 04:36:17.8+00:00`. */
export function toMillis(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value === "string" && value.trim()) {
		const raw = value.trim();
		const normalized = /^\d{4}-\d{2}-\d{2} \d/.test(raw) ? raw.replace(" ", "T") : raw;
		// JS only understands 3 millisecond digits: trim microseconds before parsing.
		const parsed = Date.parse(normalized.replace(/(\.\d{3})\d+/, "$1"));
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

/** Single-line text summary (preview/title for lists). */
export function summarize(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function stripAnsi(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/[\u001b\u009b][[()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-ORZcf-nqry=><]/g, "");
}
