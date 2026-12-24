import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureNodeBinOnPath } from "./node-path.js";

describe("ensureNodeBinOnPath", () => {
	it("prepends the running Node directory when missing", () => {
		const env: NodeJS.ProcessEnv = { Path: ["C:\\Windows\\System32", "C:\\Git\\cmd"].join(delimiter) };
		ensureNodeBinOnPath(env, "C:\\Tools\\node-v26\\node.exe");
		expect(env.Path).toBe(["C:\\Tools\\node-v26", "C:\\Windows\\System32", "C:\\Git\\cmd"].join(delimiter));
	});

	it("does not duplicate an existing entry (case-insensitive on Windows)", () => {
		const env: NodeJS.ProcessEnv = { PATH: ["C:\\Windows\\System32", "C:\\Tools\\node-v26"].join(delimiter) };
		ensureNodeBinOnPath(env, "C:\\Tools\\node-v26\\node.exe");
		expect(env.PATH).toBe(["C:\\Windows\\System32", "C:\\Tools\\node-v26"].join(delimiter));
	});

	it("creates PATH when the environment has none", () => {
		const env: NodeJS.ProcessEnv = {};
		ensureNodeBinOnPath(env, "C:\\Tools\\node-v26\\node.exe");
		expect(env.PATH).toBe("C:\\Tools\\node-v26");
	});
});
