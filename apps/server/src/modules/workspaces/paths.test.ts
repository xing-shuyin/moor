import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	PathBoundaryError,
	createLocalPathGuard,
	normalizeRemoteRoot,
	resolveLocalInside,
	resolveRemoteAny,
	resolveRemoteInside,
	shellQuote,
} from "./paths.js";

describe("remote SSH path boundary", () => {
	it("normalizes remote roots", () => {
		expect(normalizeRemoteRoot("/home/ubuntu/project/")).toBe("/home/ubuntu/project");
		expect(normalizeRemoteRoot("/")).toBe("/");
		expect(() => normalizeRemoteRoot("relative/path")).toThrow(PathBoundaryError);
	});

	it("resolves relative paths inside the root", () => {
		expect(resolveRemoteInside("/srv/app", "src/index.ts")).toBe("/srv/app/src/index.ts");
		expect(resolveRemoteInside("/srv/app", "./a/../b")).toBe("/srv/app/b");
		expect(resolveRemoteInside("/srv/app", "/srv/app/x")).toBe("/srv/app/x");
	});

	it("rejects traversal and sibling-prefix escapes", () => {
		expect(() => resolveRemoteInside("/srv/app", "../app2/secret")).toThrow(PathBoundaryError);
		expect(() => resolveRemoteInside("/srv/app", "/srv/app2/secret")).toThrow(PathBoundaryError);
		expect(() => resolveRemoteInside("/srv/app", "/etc/passwd")).toThrow(PathBoundaryError);
	});

	it("allows paths outside the root in full-access mode", () => {
		expect(resolveRemoteAny("/srv/app", "src/index.ts")).toBe("/srv/app/src/index.ts");
		expect(resolveRemoteAny("/srv/app", "/etc/passwd")).toBe("/etc/passwd");
		expect(resolveRemoteAny("/srv/app", "../other/file.txt")).toBe("/srv/other/file.txt");
	});

	it("quotes shell arguments safely", () => {
		expect(shellQuote("plain")).toBe("'plain'");
		expect(shellQuote("it's here")).toBe("'it'\\''s here'");
	});
});

describe("local path boundary", () => {
	const dirs: string[] = [];
	const temp = () => {
		const d = mkdtempSync(join(tmpdir(), "app-paths-"));
		dirs.push(d);
		return d;
	};
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("allows files inside the root and rejects outside paths", () => {
		const root = temp();
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "a.txt"), "hi");
		expect(resolveLocalInside(root, "src/a.txt")).toBe(resolve(root, "src/a.txt"));
		expect(() => resolveLocalInside(root, "../outside.txt")).toThrow(PathBoundaryError);
		const guard = createLocalPathGuard(root);
		expect(guard(resolve(root, "src", "new.txt"))).toBe(true);
		expect(guard(resolve(root, "..", "outside.txt"))).toBe(false);
	});

	it("rejects symlinks pointing outside the root", () => {
		const root = temp();
		const outside = temp();
		writeFileSync(join(outside, "secret.txt"), "secret");
		try {
			symlinkSync(outside, join(root, "link"), "junction");
		} catch {
			return; // symlink creation not permitted on this platform
		}
		expect(() => resolveLocalInside(root, "link/secret.txt")).toThrow(PathBoundaryError);
	});
});
