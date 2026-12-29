import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION, loadConfig, parseCli, usageText } from "./config.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("config", () => {
	it("keeps APP_VERSION in sync with the root package.json", () => {
		const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as { version: string };
		expect(APP_VERSION).toBe(pkg.version);
	});

	it("loads defaults", () => {
		const config = loadConfig({}, []);
		expect(config.port).toBe(8787);
		expect(config.host).toBe("127.0.0.1");
		expect(config.dataDir).toBe(resolve(repoRoot, "data"));
		expect(config.defaultWorkspace).toBe(repoRoot);
	});

	it("prefers CLI flags over environment variables", () => {
		const config = loadConfig(
			{ APP_PORT: "7000", APP_HOST: "0.0.0.0", APP_DATA_DIR: "env-data", APP_WORKSPACE: "env-ws" },
			["--port", "9001", "--host=127.0.0.2", "--data-dir", "cli-data", "--workspace", "cli-ws"],
			resolve(repoRoot, "test-cwd"),
		);
		expect(config.port).toBe(9001);
		expect(config.host).toBe("127.0.0.2");
		expect(config.dataDir).toBe(resolve(repoRoot, "test-cwd", "cli-data"));
		expect(config.defaultWorkspace).toBe(resolve(repoRoot, "test-cwd", "cli-ws"));
	});

	it("falls back to env/config defaults for invalid port values", () => {
		expect(loadConfig({ APP_PORT: "not-a-number" }, []).port).toBe(8787);
		expect(loadConfig({ APP_PORT: "70000" }, []).port).toBe(8787);
	});

	it("parses commands and help/version flags", () => {
		expect(parseCli([]).command).toBe("start");
		expect(parseCli(["status"]).command).toBe("status");
		expect(parseCli(["--help"]).help).toBe(true);
		expect(parseCli(["-v"]).version).toBe(true);
		expect(usageText()).toContain("start");
		expect(usageText()).toContain("status");
	});

	it("rejects unknown arguments", () => {
		expect(() => parseCli(["--nope"])).toThrow(/Unknown argument/);
	});

	it("supports stop and restart commands", () => {
		expect(parseCli(["stop"], {} as NodeJS.ProcessEnv, "/srv").command).toBe("stop");
		expect(parseCli(["restart"], {} as NodeJS.ProcessEnv, "/srv").command).toBe("restart");
		expect(usageText()).toContain("stop");
		expect(usageText()).toContain("restart");
	});
});
