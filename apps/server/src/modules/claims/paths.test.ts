import { describe, expect, it } from "vitest";
import { claimsOverlap, globBase, globToRegExp, normalizeClaimPath, normalizeClaimPaths } from "./paths.js";

describe("normalizeClaimPath", () => {
	const root = "D:\\keel";

	it("turns workspace-relative windows paths into posix relative paths", () => {
		expect(normalizeClaimPath(root, "src\\auth\\login.ts")).toBe("src/auth/login.ts");
		expect(normalizeClaimPath(root, "./src/../src/api/x.ts")).toBe("src/api/x.ts");
		expect(normalizeClaimPath(root, "src\\")).toBe("src");
	});

	it("relativizes absolute paths inside the workspace and keeps outside paths absolute", () => {
		expect(normalizeClaimPath(root, "D:/keel/src/a.ts")).toBe("src/a.ts");
		expect(normalizeClaimPath(root, "d:\\keel\\docs\\guide.md")).toBe("docs/guide.md");
		expect(normalizeClaimPath(root, "D:/other/x.ts")).toBe("D:/other/x.ts");
		expect(normalizeClaimPath(root, "D:/keel2/x.ts")).toBe("D:/keel2/x.ts");
	});

	it("treats the workspace root itself as `.` and drops empty input", () => {
		expect(normalizeClaimPath(root, ".")).toBe(".");
		expect(normalizeClaimPath(root, "D:/keel")).toBe(".");
		expect(normalizeClaimPath(root, "   ")).toBeNull();
	});

	it("normalizes and de-duplicates lists case-insensitively", () => {
		expect(normalizeClaimPaths(root, ["src\\A.ts", "SRC/a.ts", " src ", ""])).toEqual(["src/A.ts", "src"]);
	});
});

describe("glob helpers", () => {
	it("derives the literal directory prefix of a glob", () => {
		expect(globBase("src/**/*.ts")).toBe("src");
		expect(globBase("src/api/*.ts")).toBe("src/api");
		expect(globBase("*.md")).toBe(".");
		expect(globBase("src/a.ts")).toBe("src/a.ts");
	});

	it("compiles `*`, `**` and `?` globs", () => {
		expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true);
		expect(globToRegExp("src/*.ts").test("src/api/a.ts")).toBe(false);
		expect(globToRegExp("src/**/*.ts").test("src/a.ts")).toBe(true);
		expect(globToRegExp("src/**/*.ts").test("src/api/deep/a.ts")).toBe(true);
		expect(globToRegExp("src/a?.ts").test("src/ab.ts")).toBe(true);
	});
});

describe("claimsOverlap", () => {
	it("matches identical paths and directory/file nesting", () => {
		expect(claimsOverlap("src/a.ts", "src/a.ts")).toBe(true);
		expect(claimsOverlap("src", "src/a.ts")).toBe(true);
		expect(claimsOverlap("src/api/a.ts", "src")).toBe(true);
		expect(claimsOverlap("src/a", "src/ab")).toBe(false);
		expect(claimsOverlap("src/a.ts", "src/b.ts")).toBe(false);
	});

	it("matches globs against literals and other globs", () => {
		expect(claimsOverlap("src/**/*.ts", "src/api/x.ts")).toBe(true);
		expect(claimsOverlap("src/*.ts", "src/api/x.ts")).toBe(false);
		expect(claimsOverlap("src/**", "src")).toBe(true);
		expect(claimsOverlap("docs/**", "src/**")).toBe(false);
		expect(claimsOverlap("README.md", "*.md")).toBe(true);
		expect(claimsOverlap("packages/engine/**", "packages/engine/src/a.ts")).toBe(true);
	});

	it("is case-insensitive", () => {
		expect(claimsOverlap("SRC/A.ts", "src/a.ts")).toBe(true);
	});
});
