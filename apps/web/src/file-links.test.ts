import { describe, expect, it } from "vitest";
import { localFilePathFromHref, looksLikeFilePath, normalizeFileLinkTarget, parseFileBlockPaths } from "./features/chat/file-links";

describe("markdown file links", () => {
	it("recognises workspace file paths and strips line suffixes", () => {
		expect(looksLikeFilePath("src/App.tsx")).toBe(true);
		expect(looksLikeFilePath("README.md")).toBe(true);
		expect(looksLikeFilePath("./packages/engine/src/index.ts:12:4")).toBe(true);
		expect(looksLikeFilePath("src/a.ts#L3-L5")).toBe(true);
		expect(looksLikeFilePath("Dockerfile")).toBe(true);
		expect(looksLikeFilePath("D:\\app\\README.md")).toBe(true);
		expect(looksLikeFilePath("~/.claude/settings.json")).toBe(true);
		expect(looksLikeFilePath(".gitignore")).toBe(true);
		expect(looksLikeFilePath(".env.local")).toBe(true);
		expect(looksLikeFilePath(".md")).toBe(false);
		expect(looksLikeFilePath(".docx")).toBe(false);
		expect(looksLikeFilePath(".html")).toBe(false);
		expect(looksLikeFilePath(".git")).toBe(false);
		expect(looksLikeFilePath("Promise.all")).toBe(false);
		expect(looksLikeFilePath("JSON.parse")).toBe(false);
		expect(looksLikeFilePath("entry.done")).toBe(false);
		expect(looksLikeFilePath("console.log")).toBe(false);
		expect(looksLikeFilePath("https://example.com/a.ts")).toBe(false);
		expect(looksLikeFilePath("read/write")).toBe(false);
		expect(looksLikeFilePath("npm run build")).toBe(false);
		expect(looksLikeFilePath("src/components/")).toBe(false);
		expect(normalizeFileLinkTarget("src/a.ts#L3-L5")).toBe("src/a.ts");
		expect(normalizeFileLinkTarget("./README.md:10")).toBe("README.md");
	});

	it("resolves local markdown hrefs and ignores external links/anchors", () => {
		expect(localFilePathFromHref("./src/App.tsx")).toBe("src/App.tsx");
		expect(localFilePathFromHref("README.md#usage")).toBe("README.md");
		expect(localFilePathFromHref("file:///D:/app/README.md")).toBe("D:/app/README.md");
		expect(localFilePathFromHref("https://example.com/README.md")).toBeNull();
		expect(localFilePathFromHref("#section")).toBeNull();
		expect(localFilePathFromHref("mailto:a@b.com")).toBeNull();
	});

	it("parses explicit file block lines into preview paths (one per line, bullets/backticks/lines allowed)", () => {
		expect(parseFileBlockPaths("src/App.tsx:12\nREADME.md")).toEqual(["src/App.tsx", "README.md"]);
		expect(parseFileBlockPaths("- `~/.claude/settings.json`\n* D:\\app\\README.md")).toEqual([
			"~/.claude/settings.json",
			"D:\\app\\README.md",
		]);
		expect(parseFileBlockPaths("\n\n")).toBeNull();
		expect(parseFileBlockPaths("https://example.com/a.ts")).toBeNull();
		expect(parseFileBlockPaths("Promise.all")).toBeNull();
		expect(parseFileBlockPaths("src/App.tsx\nnot a path??")).toBeNull();
	});
});
