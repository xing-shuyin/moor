import { describe, expect, it } from "vitest";
import { parseEnvLines, splitArgs } from "./client.js";

describe("MCP client helpers", () => {
	it("splits argument lines with quotes and escapes", () => {
		expect(splitArgs("-y @modelcontextprotocol/server-filesystem C:\\work dir")).toEqual([
			"-y",
			"@modelcontextprotocol/server-filesystem",
			"C:\\work",
			"dir",
		]);
		expect(splitArgs('--root "C:\\My Work\\space" --name \'a b\'')).toEqual(["--root", "C:\\My Work\\space", "--name", "a b"]);
		expect(splitArgs("  ")).toEqual([]);
		expect(splitArgs('say "he said \\"hi\\""')).toEqual(["say", 'he said "hi"']);
	});

	it("parses KEY=VALUE env lines", () => {
		expect(parseEnvLines("API_KEY=abc\n# comment\n\nEMPTY=\nTOKEN=a=b=c\n")).toEqual({
			API_KEY: "abc",
			EMPTY: "",
			TOKEN: "a=b=c",
		});
	});
});
