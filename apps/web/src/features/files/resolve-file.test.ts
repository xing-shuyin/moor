import { describe, expect, it } from "vitest";
import { matchRelativeFilePath } from "./useFileTree";

const file = (path: string) => ({ kind: "file" as const, path });

describe("workspace relative file fallback matching", () => {
	it("accepts a unique suffix match for a basename or partial path", () => {
		const entries = [
			file("D:/app/apps/server/src/main.ts"),
			file("D:/app/apps/server/src/modules/settings/service.ts"),
			file("D:/app/apps/server/src/modules/schedules/service.ts"),
		];
		expect(matchRelativeFilePath(entries, "main.ts", true)).toBe("D:/app/apps/server/src/main.ts");
		expect(matchRelativeFilePath(entries, "settings/service.ts", true)).toBe(
			"D:/app/apps/server/src/modules/settings/service.ts",
		);
	});

	it("rejects ambiguous, non-file, absent or absolute references", () => {
		const entries = [
			file("D:/app/a/service.ts"),
			file("D:/app/b/service.ts"),
			file("D:/app/a/Settings/Service.ts"),
			{ kind: "dir" as const, path: "D:/app/a/main.ts" },
		];
		expect(matchRelativeFilePath(entries, "service.ts", true)).toBeNull();
		expect(matchRelativeFilePath(entries, "main.ts", true)).toBeNull();
		expect(matchRelativeFilePath(entries, "missing.ts", true)).toBeNull();
		expect(matchRelativeFilePath(entries, "D:/app/a/service.ts", true)).toBeNull();
		expect(matchRelativeFilePath(entries, "Settings/Service.ts", true)).toBe("D:/app/a/Settings/Service.ts");
		expect(matchRelativeFilePath(entries, "settings/service.ts", false)).toBeNull();
	});
});
