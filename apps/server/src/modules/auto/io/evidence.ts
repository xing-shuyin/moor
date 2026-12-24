import { createHash } from "node:crypto";
import type { AutoAuditResult, AutoCharter, AutoReviewAnchor } from "@app/protocol";
import { normalizeRelativePath } from "../pure/charter.js";
import { parseEvidenceAnchor } from "../pure/evidence.js";
import { git, readInside } from "./shadow.js";

/** Host-side review evidence anchor resolution (existence, line bounds, check ids, diff paths, commits, sessions). */

export interface ResolveAnchorsContext {
	/** Shadow root (git repo at the reviewed commit). */
	root: string;
	charter: AutoCharter;
	/** Changed files in the reviewed diff (workspace-relative POSIX paths). */
	diffFiles: readonly string[];
	hasSession: (sessionId: string) => boolean;
}

export interface ResolveAnchorsResult {
	anchors: AutoReviewAnchor[];
	failures: string[];
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function resolveReviewAnchors(result: AutoAuditResult, ctx: ResolveAnchorsContext): Promise<ResolveAnchorsResult> {
	const anchors: AutoReviewAnchor[] = [];
	const failures: string[] = [];
	const checkIds = new Set(ctx.charter.checks.map((c) => c.id));
	const diffFiles = new Set(ctx.diffFiles.map((p) => p.replace(/\\/g, "/")));
	for (let index = 0; index < result.concerns.length; index++) {
		const concern = result.concerns[index]!;
		const raw = concern.evidence.trim();
		const parsed = parseEvidenceAnchor(raw);
		if (!parsed) {
			failures.push(`concerns[${index}].evidence "${raw}" 不是可解析的证据锚点`);
			anchors.push({ concernIndex: index, raw, resolved: false });
			continue;
		}
		if (parsed.kind === "check") {
			if (!checkIds.has(parsed.checkId)) {
				failures.push(`concerns[${index}].evidence 引用了不存在的检查 "${parsed.checkId}"`);
				anchors.push({ concernIndex: index, raw, resolved: false });
				continue;
			}
			anchors.push({ concernIndex: index, raw, resolved: true, kind: "check", target: parsed.target });
			continue;
		}
		if (parsed.kind === "session") {
			if (!ctx.hasSession(parsed.sessionId)) {
				failures.push(`concerns[${index}].evidence 引用了不存在的会话 "${parsed.sessionId}"`);
				anchors.push({ concernIndex: index, raw, resolved: false });
				continue;
			}
			anchors.push({ concernIndex: index, raw, resolved: true, kind: "session", target: parsed.target });
			continue;
		}
		if (parsed.kind === "commit") {
			const res = await git(ctx.root, ["rev-parse", "--verify", "--quiet", `${parsed.sha}^{commit}`]).catch(() => ({ ok: false }));
			if (!res.ok) {
				failures.push(`concerns[${index}].evidence 引用了无法解析的 commit "${parsed.sha}"`);
				anchors.push({ concernIndex: index, raw, resolved: false });
				continue;
			}
			anchors.push({ concernIndex: index, raw, resolved: true, kind: "commit", target: parsed.target });
			continue;
		}
		if (parsed.kind === "diff") {
			const path = normalizeRelativePath(parsed.path);
			if (!path || !diffFiles.has(path)) {
				failures.push(`concerns[${index}].evidence 引用的 diff 路径不在本次改动中 "${parsed.path}"`);
				anchors.push({ concernIndex: index, raw, resolved: false });
				continue;
			}
			anchors.push({ concernIndex: index, raw, resolved: true, kind: "diff", target: path });
			continue;
		}
		// path:line
		const file = normalizeRelativePath(parsed.file);
		if (!file) {
			failures.push(`concerns[${index}].evidence 路径越界或非法 "${parsed.file}"`);
			anchors.push({ concernIndex: index, raw, resolved: false });
			continue;
		}
		const read = await readInside(ctx.root, file);
		if (!read.ok) {
			failures.push(`concerns[${index}].evidence 指向的文件不存在 "${file}"`);
			anchors.push({ concernIndex: index, raw, resolved: false });
			continue;
		}
		const lines = read.text.replace(/\r\n/g, "\n").split("\n");
		if (parsed.line > lines.length) {
			failures.push(`concerns[${index}].evidence 行号越界 "${file}:${parsed.line}"（文件共 ${lines.length} 行）`);
			anchors.push({ concernIndex: index, raw, resolved: false });
			continue;
		}
		const start = Math.max(0, parsed.line - 3);
		const end = Math.min(lines.length, parsed.line + 2);
		const excerpt = lines.slice(start, end).join("\n");
		anchors.push({
			concernIndex: index,
			raw,
			resolved: true,
			kind: "path_line",
			target: `${file}:${parsed.line}`,
			excerptSha256: sha256(excerpt),
		});
	}
	return { anchors, failures };
}
