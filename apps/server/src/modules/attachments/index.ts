export {
	AttachmentsService,
	MAX_ATTACHMENTS_PER_MESSAGE,
	MAX_INLINE_IMAGE_BYTES,
	MAX_UPLOAD_BYTES,
	uploadDir,
	extractUploadRefs,
	normalizeUploadPath,
	type AttachmentsServiceOptions,
	type UserContentResult,
} from "./service.js";
export { registerAttachmentRoutes } from "./routes.js";
export { isImageMime, isInlineImageMime, mimeOfName, sniffMime } from "./sniff.js";
