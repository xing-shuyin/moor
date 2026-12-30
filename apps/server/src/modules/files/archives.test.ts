import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTarGz, createTempArchive } from "./archives.js";

/** Minimal tar reader for assertions: returns entry name → utf8 content ("" for directories). */
function readTarGz(buf: Buffer): Map<string, string> {
	const tar = gunzipSync(buf);
	const entries = new Map<string, string>();
	let offset = 0;
	let paxPath: string | null = null;
	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((b) => b === 0)) break;
		// Every header must carry a valid checksum ("%06o\0 "), otherwise real tar tools reject the archive.
		const stored = header.subarray(148, 154).toString("ascii");
		const unsigned = Buffer.from(header);
		unsigned.fill(0x20, 148, 156);
		let sum = 0;
		for (const byte of unsigned) sum += byte;
		expect(Number.parseInt(stored, 8)).toBe(sum);
		expect(header[154]).toBe(0);
		expect(header[155]).toBe(0x20);
		expect(header.subarray(257, 265).toString("ascii")).toBe("ustar\u000000");
		const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
		const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
		const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0/g, "").trim() || "0", 8);
		const type = String.fromCharCode(header[156]);
		offset += 512;
		const content = tar.subarray(offset, offset + size).toString("utf8");
		offset += size + ((512 - (size % 512)) % 512);
		if (type === "x") {
			const match = /^\d+ path=(.*)\n$/.exec(content);
			if (match) paxPath = match[1] ?? null;
			continue;
		}
		const fullName = paxPath ?? (prefix ? `${prefix}/${name}` : name);
		paxPath = null;
		entries.set(fullName, type === "5" ? "" : content);
	}
	return entries;
}

describe("file manager archives", () => {
	let work = "";

	beforeAll(async () => {
		work = await mkdtemp(join(tmpdir(), "moor-archives-test-"));
		await mkdir(join(work, "proj", "sub"), { recursive: true });
		await writeFile(join(work, "proj", "a.txt"), "hello");
		await writeFile(join(work, "proj", "sub", "b.txt"), "world");
		await mkdir(join(work, "proj", "empty"));
	});

	afterAll(async () => {
		await rm(work, { recursive: true, force: true });
	});

	it("packs a folder into <name>.tar.gz with nested entries and contents", async () => {
		const archive = await createTarGz(join(work, "proj"));
		expect(archive.name).toBe("proj.tar.gz");
		expect(archive.path).toBe(join(work, "proj.tar.gz"));
		const entries = readTarGz(await readFile(archive.path));
		expect([...entries.keys()].sort()).toEqual([
			"proj/",
			"proj/a.txt",
			"proj/empty/",
			"proj/sub/",
			"proj/sub/b.txt",
		]);
		expect(entries.get("proj/a.txt")).toBe("hello");
		expect(entries.get("proj/sub/b.txt")).toBe("world");
	});

	it("packs a single file and never overwrites an existing archive", async () => {
		const first = await createTarGz(join(work, "proj", "a.txt"), join(work, "out"));
		const second = await createTarGz(join(work, "proj", "a.txt"), join(work, "out"));
		expect(first.name).toBe("a.txt.tar.gz");
		expect(second.name).toBe("a.txt-2.tar.gz");
		expect(second.path).not.toBe(first.path);
		const entries = readTarGz(await readFile(first.path));
		expect(entries.get("a.txt")).toBe("hello");
	});

	it("handles long/unicode paths through a PAX header", async () => {
		const longDir = join(work, "long");
		const deep = join(longDir, "深".repeat(40), "nested");
		await mkdir(deep, { recursive: true });
		await writeFile(join(deep, "文件.txt"), "deep");
		const archive = await createTarGz(longDir, join(work, "out"));
		const entries = readTarGz(await readFile(archive.path));
		expect(entries.get(`long/${"深".repeat(40)}/nested/文件.txt`)).toBe("deep");
	});

	it("skips symlinks instead of failing or recursing forever", async () => {
		const root = join(work, "links");
		await mkdir(root, { recursive: true });
		await writeFile(join(root, "real.txt"), "real");
		await symlink(join(root, "real.txt"), join(root, "alias.txt")).catch(() => {});
		const archive = await createTarGz(root, join(work, "out"));
		const entries = readTarGz(await readFile(archive.path));
		expect(entries.get("links/real.txt")).toBe("real");
		expect(entries.has("links/alias.txt")).toBe(false);
	});

	it("rejects filesystem roots and keeps the download temp archive removable", async () => {
		await expect(createTarGz("/")).rejects.toThrow();
		const temp = await createTempArchive(join(work, "proj"));
		expect(temp.name).toBe("proj.tar.gz");
		await rm(temp.cleanupDir, { recursive: true, force: true });
	});
});
