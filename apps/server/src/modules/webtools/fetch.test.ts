import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { fetchAsText, htmlToReadable } from "./fetch.js";

describe("htmlToReadable", () => {
	it("extracts title and readable markdown without scripts/styles", () => {
		const html = `<!doctype html><html><head><title> App &amp; Docs </title><style>.x{color:red}</style></head>
		<body><script>alert('x')</script><h1>Hello</h1><p>Use <a href="/guide">the guide</a> &amp; enjoy.</p><ul><li>One</li><li>Two</li></ul></body></html>`;
		const md = htmlToReadable(html, true, "https://example.com/docs/");
		expect(md.title).toBe("App & Docs");
		expect(md.text).toContain("# Hello");
		expect(md.text).toContain("[the guide](https://example.com/guide)");
		expect(md.text).toContain("- One");
		expect(md.text).toContain("& enjoy");
		expect(md.text).not.toContain("alert");
		expect(md.text).not.toContain("color:red");
		const plain = htmlToReadable(html, false);
		expect(plain.text).not.toContain("<");
		expect(plain.text).toContain("Hello");
	});

	it("truncates responses larger than MAX_BYTES instead of failing with a RangeError", async () => {
		const body = `START-${"A".repeat(2_100_000)}-END`;
		const server = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
			res.end(body);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const address = server.address() as { port: number };
		try {
			const res = await fetchAsText(
				{ url: `http://127.0.0.1:${address.port}/big`, format: "text", maxChars: 1000 },
				new AbortController().signal,
			);
			expect(res.isError ?? false).toBe(false);
			const text = res.content
				.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			expect(text).not.toContain("Failed to read response body");
			expect(text).toContain("START-");
			expect(text).not.toContain("-END");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
