import { describe, expect, it } from "vitest";
import { parsePorcelainStatus } from "./service.js";

describe("git porcelain status parsing", () => {
	it("parses branch tracking info and file entries", () => {
		const raw = [
			"## main...origin/main [ahead 1, behind 2]",
			"M  staged.ts",
			" M unstaged.ts",
			"MM both.ts",
			"?? new file.txt",
			"R  renamed-new.ts",
			"renamed-old.ts",
			"",
		].join("\0");
		const status = parsePorcelainStatus(raw);
		expect(status.branch).toBe("main");
		expect(status.upstream).toBe("origin/main");
		expect(status.ahead).toBe(1);
		expect(status.behind).toBe(2);
		expect(status.files).toHaveLength(5);
		expect(status.files[0]).toMatchObject({ path: "staged.ts", status: "M", staged: true, unstaged: false });
		expect(status.files[1]).toMatchObject({ path: "unstaged.ts", status: "M", staged: false, unstaged: true });
		expect(status.files[2]).toMatchObject({ path: "both.ts", staged: true, unstaged: true });
		expect(status.files[3]).toMatchObject({ path: "new file.txt", status: "??", staged: false, unstaged: true });
		expect(status.files[4]).toMatchObject({ path: "renamed-new.ts", origPath: "renamed-old.ts", status: "R", staged: true });
	});

	it("handles repositories without commits", () => {
		const status = parsePorcelainStatus("## No commits yet on master\0A  first.txt\0");
		expect(status.branch).toBe("master");
		expect(status.ahead).toBe(0);
		expect(status.files[0]).toMatchObject({ path: "first.txt", status: "A", staged: true });
	});
});
