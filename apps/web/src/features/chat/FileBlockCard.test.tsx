/// <reference types="@testing-library/jest-dom/vitest" />
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { storageKey } from "../../app-identity";
import { FileBlockCard } from "./FileBlockCard";

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem(storageKey("workspace"), "ws 1");
	// The size probe is irrelevant here; keep it pending so no state update lands after the assertions.
	vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
});

describe("FileBlockCard inline media", () => {
	it("renders a video file as a directly playable player pointing at the media endpoint", () => {
		const { container } = render(<FileBlockCard paths={["clips/demo.mp4"]} />);
		const video = container.querySelector("video.md-media-video");
		expect(video).not.toBeNull();
		expect(video!.getAttribute("src")).toBe("/api/workspaces/ws%201/media?path=clips%2Fdemo.mp4");
		expect(video!.hasAttribute("controls")).toBe(true);
		expect(video!.getAttribute("preload")).toBe("metadata");
		expect(screen.getByText("demo.mp4")).toBeInTheDocument();
	});

	it("renders an audio file as an inline player", () => {
		const { container } = render(<FileBlockCard paths={["voice/note.mp3"]} />);
		const audio = container.querySelector("audio.md-media-audio");
		expect(audio).not.toBeNull();
		expect(audio!.getAttribute("src")).toBe("/api/workspaces/ws%201/media?path=voice%2Fnote.mp3");
		expect(audio!.hasAttribute("controls")).toBe(true);
	});

	it("shows an image inline with zoom-on-click instead of a preview-first card", () => {
		const { container } = render(<FileBlockCard paths={["shots/a.png"]} />);
		const img = container.querySelector(".md-media-image img");
		expect(img?.getAttribute("src")).toBe("/api/workspaces/ws%201/media?path=shots%2Fa.png");
		expect(container.querySelector(".md-file-card")).toBeNull();
	});

	it("keeps non-media files as click-to-preview cards", () => {
		const { container } = render(<FileBlockCard paths={["src/index.ts"]} onPreviewFile={() => {}} />);
		expect(container.querySelector(".md-file-card")).not.toBeNull();
		expect(container.querySelector(".md-media-card")).toBeNull();
	});
});
