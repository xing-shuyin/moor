import { describe, expect, it } from "vitest";
import { makeComposerRef, makeConversationRef, refKey, refSerializedText } from "./features/chat/composer-refs";
import { parseTextRefs } from "./features/chat/text-refs";

describe("conversation composer references", () => {
	it("serializes as @`conv:<id>` and dedupes by conversation id", () => {
		const ref = makeConversationRef("abc12345", "排查登录问题");
		expect(ref.kind).toBe("conversation");
		expect(ref.path).toBe("conv:abc12345");
		expect(ref.label).toBe("排查登录问题");
		expect(refSerializedText(ref)).toBe("@`conv:abc12345`");
		expect(refKey(ref)).toBe(refKey(makeConversationRef("abc12345", "其它标题")));
		expect(refKey(makeComposerRef("src/a.ts"))).not.toBe(refKey(ref));
	});

	it("parseTextRefs recognizes backtick-wrapped and plain @conv:<id> without breaking emails or file refs", () => {
		const refs = parseTextRefs("请参考 @`conv:abc12345` 和 @conv:def_6789，以及普通 @src/index.ts 与 foo@bar.com。");
		const convs = refs.filter((r) => r.kind === "conversation").map((r) => r.path);
		expect(convs).toEqual(["conv:abc12345", "conv:def_6789"]);
		expect(refs.some((r) => r.path === "src/index.ts")).toBe(true);
	});
});
