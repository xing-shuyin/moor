import { describe, expect, it } from "vitest";
import {
	archiveNameFromDisposition,
	folderEntriesFromFileList,
	joinHostPath,
} from "./fileTransfer";

function fakeFile(name: string, rel: string): File {
	const file = new File(["x"], name);
	Object.defineProperty(file, "webkitRelativePath", { value: rel });
	return file;
}

describe("fileTransfer helpers", () => {
	it("joins host directories with POSIX relative paths", () => {
		expect(joinHostPath("D:/moor", "photos/a.png")).toBe("D:/moor/photos/a.png");
		expect(joinHostPath("D:/", "a.png")).toBe("D:/a.png");
		expect(joinHostPath("D:\\moor\\", "/sub/a.png")).toBe("D:/moor/sub/a.png");
		expect(joinHostPath("/home/u", "x/y")).toBe("/home/u/x/y");
		expect(joinHostPath("", "a/b")).toBe("a/b");
	});

	it("reads the archive filename from Content-Disposition", () => {
		expect(
			archiveNameFromDisposition("attachment; filename*=UTF-8''proj%20one.tar.gz", "fallback.tar.gz"),
		).toBe("proj one.tar.gz");
		expect(archiveNameFromDisposition('attachment; filename="plain.tar.gz"', "fallback.tar.gz")).toBe(
			"plain.tar.gz",
		);
		expect(archiveNameFromDisposition(null, "fallback.tar.gz")).toBe("fallback.tar.gz");
	});

	it("derives folder entries (including nested and empty ones) from webkitdirectory input", () => {
		const entries = folderEntriesFromFileList([
			fakeFile("a.png", "root/a.png"),
			fakeFile("b.txt", "root/sub/deep/b.txt"),
			fakeFile("c.txt", "root/sub/c.txt"),
		]);
		expect(entries.filter((e) => !e.file).map((e) => e.path)).toEqual(["root", "root/sub", "root/sub/deep"]);
		expect(entries.filter((e) => e.file).map((e) => e.path)).toEqual([
			"root/a.png",
			"root/sub/deep/b.txt",
			"root/sub/c.txt",
		]);
	});

	it("accepts bare filenames when webkitRelativePath is missing", () => {
		const entries = folderEntriesFromFileList([new File(["x"], "only.txt")]);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.path).toBe("only.txt");
	});
});
