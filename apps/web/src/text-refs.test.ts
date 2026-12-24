import { describe, expect, it } from "vitest";
import { parseTextRefs } from "./features/chat/text-refs";

describe("parseTextRefs", () => {
	it("finds file, folder and line-range references with offsets", () => {
		const text = "看看 @README.md 和 @apps/ 以及 @src/a.ts#L3-L5,请继续";
		const refs = parseTextRefs(text);
		expect(refs.map((r) => ({ raw: r.raw, path: r.path, kind: r.kind }))).toEqual([
			{ raw: "@README.md", path: "README.md", kind: "file" },
			{ raw: "@apps/", path: "apps", kind: "dir" },
			{ raw: "@src/a.ts#L3-L5", path: "src/a.ts", kind: "lines" },
		]);
		expect(refs[2]!.ranges).toEqual([{ start: 3, end: 5 }]);
		expect(text.slice(refs[0]!.start, refs[0]!.end)).toBe("@README.md");
		expect(text.slice(refs[2]!.start, refs[2]!.end)).toBe("@src/a.ts#L3-L5");
	});

	it("strips trailing punctuation, supports backtick paths with spaces and ignores emails/URLs", () => {
		const refs = parseTextRefs("文件 @`my dir/a b.ts`。 还有 @.app/uploads/pic.png, mail a@b.com https://x.y/@z");
		expect(refs.map((r) => r.raw)).toEqual(["@`my dir/a b.ts`", "@.app/uploads/pic.png"]);
		expect(refs[0]!.path).toBe("my dir/a b.ts");
		expect(refs[1]!.path).toBe(".app/uploads/pic.png");
	});
});
