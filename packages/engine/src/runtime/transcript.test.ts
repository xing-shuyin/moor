import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	Transcript,
	TranscriptHeldError,
	TranscriptLeaseRegistry,
	TranscriptNotFoundError,
} from "./transcript.js";

describe("Transcript fail-closed creation/open", () => {
	it("create never overwrites an existing transcript file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-transcript-test-"));
		const file = join(dir, "conv.jsonl");
		const transcript = await Transcript.create(file, { sessionId: "s1" });
		await transcript.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const before = await readFile(file, "utf8");

		await expect(Transcript.create(file, { sessionId: "s2" })).rejects.toThrow();
		expect(await readFile(file, "utf8")).toBe(before);
	});

	it("open reports a dedicated not-found error only for missing files", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-transcript-test-"));
		await expect(Transcript.open(join(dir, "missing.jsonl"))).rejects.toBeInstanceOf(TranscriptNotFoundError);
	});

	it("open rejects corrupt JSONL without modifying the file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-transcript-test-"));
		const file = join(dir, "conv.jsonl");
		await Transcript.create(file, { sessionId: "s1" });
		await writeFile(file, `${await readFile(file, "utf8")}{not json\n`, "utf8");
		const before = await readFile(file, "utf8");

		await expect(Transcript.open(file)).rejects.toThrow();
		expect(await readFile(file, "utf8")).toBe(before);
	});

	it("open rejects a held lease instead of letting callers clobber the transcript", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-transcript-test-"));
		const file = join(dir, "conv.jsonl");
		await Transcript.create(file, { sessionId: "s1" });
		const leases = new TranscriptLeaseRegistry();
		const first = await Transcript.open(file, { leases, owner: "owner-a" });
		const before = await readFile(file, "utf8");

		await expect(Transcript.open(file, { leases, owner: "owner-b" })).rejects.toBeInstanceOf(TranscriptHeldError);
		expect(await readFile(file, "utf8")).toBe(before);
		first.release?.();
	});
});
