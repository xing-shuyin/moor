import type { AutoReviewAnchor } from "@app/protocol";

/** Pure evidence-anchor parsing shared by review output validation and host resolution. */

export type ParsedEvidenceAnchor =
	| { kind: "path_line"; raw: string; file: string; line: number; target: string }
	| { kind: "check"; raw: string; checkId: string; target: string }
	| { kind: "commit"; raw: string; sha: string; target: string }
	| { kind: "diff"; raw: string; path: string; target: string }
	| { kind: "session"; raw: string; sessionId: string; target: string };

export type ReviewAnchorResolution = Omit<AutoReviewAnchor, "concernIndex" | "raw">;

/** Parse an evidence string into an anchor. Returns null when it is not one of the accepted anchor formats. */
export function parseEvidenceAnchor(raw: string): ParsedEvidenceAnchor | null {
	const value = raw.trim();
	if (!value || value.length > 500) return null;
	if (value.startsWith("check:")) {
		const checkId = value.slice("check:".length).trim();
		return checkId && !/\s/.test(checkId) ? { kind: "check", raw: value, checkId, target: checkId } : null;
	}
	if (value.startsWith("session:")) {
		const sessionId = value.slice("session:".length).trim();
		return sessionId && !/\s/.test(sessionId) ? { kind: "session", raw: value, sessionId, target: sessionId } : null;
	}
	if (value.startsWith("commit:")) {
		const sha = value.slice("commit:".length).trim();
		return /^[0-9a-fA-F]{7,40}$/.test(sha) ? { kind: "commit", raw: value, sha, target: sha } : null;
	}
	if (value.startsWith("diff:")) {
		const path = value.slice("diff:".length).trim();
		return path && !/\s/.test(path) ? { kind: "diff", raw: value, path, target: path } : null;
	}
	const lineMatch = /^(.*):(\d+)$/.exec(value);
	if (lineMatch && lineMatch[1] && !/\s/.test(lineMatch[1])) {
		const file = lineMatch[1];
		const line = Number(lineMatch[2]);
		if (Number.isInteger(line) && line >= 1) return { kind: "path_line", raw: value, file, line, target: value };
	}
	if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) {
		return { kind: "check", raw: value, checkId: value, target: value };
	}
	return null;
}
