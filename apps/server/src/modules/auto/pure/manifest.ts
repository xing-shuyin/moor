import { createHash } from "node:crypto";
import type { AutoDeliveryManifest } from "@app/protocol";

/** Canonical manifest serialization + section/root hashing + verification (pure, node:crypto only). */

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Stable canonical JSON: object keys sorted, no whitespace, undefined object fields omitted. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export const MANIFEST_SECTIONS = ["run", "charter", "pipeline", "acceptance", "verification", "reviews", "humanActions", "environment", "risk", "assurance"] as const;

/** Build a self-contained manifest envelope from section payloads (each payload is canonicalized + hashed). */
export function buildDeliveryManifest(data: Record<string, unknown>): AutoDeliveryManifest {
	const sections: Record<string, string> = {};
	const sectionHashes: Record<string, string> = {};
	for (const name of MANIFEST_SECTIONS) {
		const text = canonicalJson(data[name] ?? {});
		sections[name] = text;
		sectionHashes[name] = sha256Hex(text);
	}
	const rootSha256 = sha256Hex(canonicalJson({ manifestVersion: 1, sectionHashes }));
	return { manifestVersion: 1, sections, sectionHashes, rootSha256 };
}

/** Recompute hashes from the manifest's own sections; detects tampered/edited manifest content. */
export function verifyDeliveryManifest(manifest: unknown): { ok: boolean; errors: string[] } {
	const errors: string[] = [];
	if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return { ok: false, errors: ["manifest 不是对象"] };
	const m = manifest as Partial<AutoDeliveryManifest>;
	if (m.manifestVersion !== 1) errors.push("manifestVersion 必须为 1");
	if (!m.sections || typeof m.sections !== "object" || Array.isArray(m.sections)) {
		errors.push("sections 缺失");
		return { ok: false, errors };
	}
	if (!m.sectionHashes || typeof m.sectionHashes !== "object" || Array.isArray(m.sectionHashes)) {
		errors.push("sectionHashes 缺失");
		return { ok: false, errors };
	}
	for (const name of MANIFEST_SECTIONS) {
		const text = (m.sections as Record<string, unknown>)[name];
		const expected = (m.sectionHashes as Record<string, unknown>)[name];
		if (typeof text !== "string") {
			errors.push(`sections.${name} 缺失或不是字符串`);
			continue;
		}
		if (sha256Hex(text) !== expected) errors.push(`sectionHashes.${name} 与内容不一致`);
	}
	const recomputedRoot = sha256Hex(canonicalJson({ manifestVersion: 1, sectionHashes: m.sectionHashes }));
	if (recomputedRoot !== m.rootSha256) errors.push("rootSha256 不一致");
	return { ok: errors.length === 0, errors };
}
