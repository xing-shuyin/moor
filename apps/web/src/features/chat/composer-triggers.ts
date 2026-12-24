export type ComposerTrigger =
	| { kind: "slash"; start: 0; end: number; query: string }
	| { kind: "at"; start: number; end: number; query: string };

export interface SlashInvocation {
	name: string;
	args: string;
	raw: string;
}

function isAtBoundary(ch: string | undefined): boolean {
	if (ch === undefined) return true;
	if (ch === "@") return false;
	return !/[A-Za-z0-9_]/.test(ch);
}

/**
 * Find the active slash-command or @ mention token for the current serialized text and caret offset.
 * Slash commands only trigger when the whole input is a single `/query` token; mentions trigger for
 * an `@query` token immediately before the caret (whitespace ends the query).
 */
export function detectComposerTrigger(text: string, caret: number): ComposerTrigger | null {
	const src = typeof text === "string" ? text : "";
	const end = Math.max(0, Math.min(Number.isFinite(caret) ? Math.floor(caret) : src.length, src.length));
	if (end === src.length) {
		const slash = src.match(/^\/([^\s]*)$/);
		if (slash) return { kind: "slash", start: 0, end, query: (slash[1] ?? "").toLowerCase() };
	}
	const before = src.slice(0, end);
	const at = before.lastIndexOf("@");
	if (at === -1) return null;
	if (!isAtBoundary(at > 0 ? before[at - 1] : undefined)) return null;
	const query = before.slice(at + 1);
	if (/[\s@]/.test(query)) return null;
	return { kind: "at", start: at, end, query };
}

/** Parse a submitted slash invocation (`/name args…`); null for ordinary messages. */
export function parseSlashInvocation(text: string): SlashInvocation | null {
	const trimmed = (text ?? "").trim();
	const match = trimmed.match(/^\/([A-Za-z0-9_.:-]+)(?:\s+([\s\S]*))?$/);
	if (!match) return null;
	return { name: match[1]!.toLowerCase(), args: (match[2] ?? "").trim(), raw: trimmed };
}

function scoreCommandName(query: string, name: string): number | null {
	if (!query) return 0;
	if (name === query) return 0;
	if (name.startsWith(query)) return 10 + (name.length - query.length);
	const segments = name.split(/[-_:./]+/);
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i]!;
		if (segment.startsWith(query)) return 20 + i * 10 + (segment.length - query.length);
	}
	const includes = name.indexOf(query);
	if (includes !== -1) return 100 + includes;
	let qi = 0;
	let gaps = 0;
	let last = -1;
	for (let i = 0; i < name.length && qi < query.length; i++) {
		if (name[i] !== query[qi]) continue;
		if (last !== -1 && i !== last + 1) gaps += i - last - 1;
		last = i;
		qi += 1;
	}
	return qi === query.length ? 200 + gaps : null;
}

/** Filter slash commands by prefix/segment/includes/subsequence; empty query keeps registration order. */
export function filterSlashCommands<T extends { name: string; order?: number }>(
	commands: readonly T[],
	query: string,
): T[] {
	const q = (query ?? "").trim().toLowerCase();
	if (!q) {
		return [...commands].sort((a, b) => {
			const order = (a.order ?? 100) - (b.order ?? 100);
			return order !== 0 ? order : a.name.localeCompare(b.name);
		});
	}
	const scored: Array<{ command: T; score: number; index: number }> = [];
	commands.forEach((command, index) => {
		const score = scoreCommandName(q, command.name.toLowerCase());
		if (score !== null) scored.push({ command, score, index });
	});
	return scored
		.sort((a, b) => a.score - b.score || a.index - b.index)
		.map((entry) => entry.command);
}
