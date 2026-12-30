import { describe, expect, it } from "vitest";
import { mediaKindOfPath, rewriteLocalMediaImages, workspaceMediaUrl } from "./media";

describe("mediaKindOfPath", () => {
	it("classifies images, video and audio by extension", () => {
		expect(mediaKindOfPath("shots/a.png")).toBe("image");
		expect(mediaKindOfPath("shots/hero.SVG")).toBe("image");
		expect(mediaKindOfPath("clips/demo.mp4")).toBe("video");
		expect(mediaKindOfPath("clips/run.webm#L10")).toBe("video");
		expect(mediaKindOfPath("voice/note.m4a")).toBe("audio");
		expect(mediaKindOfPath("voice/note.mp3")).toBe("audio");
	});

	it("ignores non-media files, dotfiles and bare extension tokens", () => {
		expect(mediaKindOfPath("src/index.ts")).toBeNull();
		expect(mediaKindOfPath("notes/readme.md")).toBeNull();
		expect(mediaKindOfPath(".png")).toBeNull();
		expect(mediaKindOfPath("clips/")).toBeNull();
		expect(mediaKindOfPath("")).toBeNull();
	});
});

describe("workspaceMediaUrl", () => {
	it("encodes workspace, path and normalizes backslashes", () => {
		expect(workspaceMediaUrl("ws 1", "shots\\a b.png")).toBe("/api/workspaces/ws%201/media?path=shots%2Fa%20b.png");
	});
});

describe("rewriteLocalMediaImages", () => {
	it("rewrites local image sources and keeps remote / data / app URLs", () => {
		const html =
			'<p><img src="shots/a.png" alt="a"></p>' +
			'<p><img src="https://example.com/x.png"></p>' +
			'<p><img src="data:image/png;base64,AAAA"></p>' +
			'<p><img src="/api/workspaces/w/attachments/raw?path=x.png"></p>';
		const out = rewriteLocalMediaImages(html, "w1");
		expect(out).toContain('src="/api/workspaces/w1/media?path=shots%2Fa.png"');
		expect(out).toContain('src="https://example.com/x.png"');
		expect(out).toContain('src="data:image/png;base64,AAAA"');
		expect(out).toContain('src="/api/workspaces/w/attachments/raw?path=x.png"');
	});

	it("leaves non-file sources and HTML without images untouched", () => {
		expect(rewriteLocalMediaImages('<p><img src="logo"></p>', "w1")).toBe('<p><img src="logo"></p>');
		expect(rewriteLocalMediaImages("<p>no images</p>", "w1")).toBe("<p>no images</p>");
		expect(rewriteLocalMediaImages('<img src="shots/a.png">', "")).toBe('<img src="shots/a.png">');
	});
});
