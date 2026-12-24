import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { execEnv } from "./exec-env.js";

describe("execEnv", () => {
	it("inherits the full global environment and adds only requested values", () => {
		const source: NodeJS.ProcessEnv = {
			PATH: "C:/bin",
			JAVA_HOME: "C:/jdk",
			PYTHONPATH: "C:/py",
			CUSTOM_TOOL_FLAG: "yes",
		};
		const env = execEnv({ ci: true }, source);
		expect(env).toEqual({ ...source, CI: "1" });
		expect(source.CI).toBeUndefined();
	});

	it("applies local overrides and removes undefined keys without touching the source", () => {
		const source: NodeJS.ProcessEnv = { PATH: "C:/bin", FOO: "old", NUMBER: "1", KEEP: "ok" };
		const env = execEnv({ overrides: { FOO: "new", NUMBER: undefined, BAR: "baz" } }, source);
		expect(env.FOO).toBe("new");
		expect(env.NUMBER).toBeUndefined();
		expect(env.BAR).toBe("baz");
		expect(env.KEEP).toBe("ok");
		expect(source.FOO).toBe("old");
		expect(source.NUMBER).toBe("1");
	});

	it("strips only explicitly requested keys", () => {
		const source: NodeJS.ProcessEnv = { PATH: "C:/bin", ACP_GATEWAY_TOKEN: "x", ACP_GATEWAY_URL: "y", JAVA_HOME: "C:/jdk" };
		const env = execEnv({ strip: ["ACP_GATEWAY_TOKEN", "ACP_GATEWAY_URL"] }, source);
		expect(env.ACP_GATEWAY_TOKEN).toBeUndefined();
		expect(env.ACP_GATEWAY_URL).toBeUndefined();
		expect(env.PATH).toBe("C:/bin");
		expect(env.JAVA_HOME).toBe("C:/jdk");
	});

	it("prepends extra PATH entries without duplicating existing ones", () => {
		const sep = delimiter;
		const source: NodeJS.ProcessEnv = { PATH: ["C:/Windows", "C:/Tools"].join(sep) };
		const env = execEnv({ extraPath: ["C:/Tools", "C:/New"] }, source);
		expect(env.PATH).toBe(["C:/New", "C:/Windows", "C:/Tools"].join(sep));
	});
});
