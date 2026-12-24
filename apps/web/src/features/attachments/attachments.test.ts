import { describe, expect, it } from "vitest";
import { annotationPoint } from "./annotations";
import { isImageAttachmentPath, isUploadPath, normalizeAttachmentPath } from "./attachments";

describe("attachment path helpers", () => {
	it("normalizes slashes and detects upload paths", () => {
		expect(normalizeAttachmentPath(".app\\uploads\\a.png")).toBe(".app/uploads/a.png");
		expect(isUploadPath(".app/uploads/a.png")).toBe(true);
		expect(isUploadPath(".app/uploads")).toBe(true);
		expect(isUploadPath("src/a.png")).toBe(false);
		expect(isUploadPath(".app/uploads-evil/a.png")).toBe(false);
	});

	it("recognizes uploaded raster images", () => {
		expect(isImageAttachmentPath(".app/uploads/paste-abc.png")).toBe(true);
		expect(isImageAttachmentPath(".app/uploads/photo.JPEG")).toBe(true);
		expect(isImageAttachmentPath(".app/uploads/notes.txt")).toBe(false);
		expect(isImageAttachmentPath("docs/pic.png")).toBe(false);
	});
});

describe("annotation geometry", () => {
	it("maps client coordinates into clamped image pixels", () => {
		const rect = { left: 100, top: 50, width: 200, height: 100 };
		expect(annotationPoint(200, 100, rect, 400, 200)).toEqual({ x: 200, y: 100 });
		expect(annotationPoint(0, 0, rect, 400, 200)).toEqual({ x: 0, y: 0 });
		expect(annotationPoint(9999, 9999, rect, 400, 200)).toEqual({ x: 400, y: 200 });
	});
});
