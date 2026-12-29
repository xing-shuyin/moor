import { gunzipSync, inflateRawSync } from "node:zlib";

/**
 * Minimal archive readers for the self-updater.
 *
 * Release assets ship a single executable inside a `.tar.gz` (macOS/Linux) or `.zip` (Windows)
 * archive. The updater must work on a bare installed machine where `tar`/`unzip` may be missing,
 * so extraction is implemented in-process. A plain (uncompressed) binary is passed through as-is,
 * matching the installer's uncompressed fallback.
 */
export function extractFromArchive(archiveName: string, data: Buffer, fileName: string): Buffer {
	const lower = archiveName.toLowerCase();
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return extractFromTar(gunzipSync(data), fileName);
	if (lower.endsWith(".zip")) return extractFromZip(data, fileName);
	return data;
}

function extractFromTar(tar: Buffer, fileName: string): Buffer {
	let offset = 0;
	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break; // end-of-archive marker
		const name = readCString(header, 0, 100);
		const prefix = readCString(header, 345, 155);
		const fullName = prefix ? `${prefix}/${name}` : name;
		const sizeText = readCString(header, 124, 12).trim();
		const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
		const type = String.fromCharCode(header[156] ?? 0);
		const dataStart = offset + 512;
		if ((type === "0" || type === "\0" || type === "") && matches(fullName, fileName)) {
			return Buffer.from(tar.subarray(dataStart, dataStart + size));
		}
		offset = dataStart + Math.ceil(size / 512) * 512;
	}
	throw new Error(`归档中未找到 ${fileName}`);
}

function extractFromZip(zip: Buffer, fileName: string): Buffer {
	const eocd = findZipEndOfCentralDirectory(zip);
	const total = zip.readUInt16LE(eocd + 10);
	let ptr = zip.readUInt32LE(eocd + 16);
	for (let index = 0; index < total; index += 1) {
		if (ptr + 46 > zip.length || zip.readUInt32LE(ptr) !== 0x02014b50) break;
		const method = zip.readUInt16LE(ptr + 10);
		const compressedSize = zip.readUInt32LE(ptr + 20);
		const nameLen = zip.readUInt16LE(ptr + 28);
		const extraLen = zip.readUInt16LE(ptr + 30);
		const commentLen = zip.readUInt16LE(ptr + 32);
		const localOffset = zip.readUInt32LE(ptr + 42);
		const name = zip.toString("utf8", ptr + 46, ptr + 46 + nameLen);
		if (matches(name, fileName)) {
			const localNameLen = zip.readUInt16LE(localOffset + 26);
			const localExtraLen = zip.readUInt16LE(localOffset + 28);
			const dataStart = localOffset + 30 + localNameLen + localExtraLen;
			const raw = zip.subarray(dataStart, dataStart + compressedSize);
			return method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
		}
		ptr += 46 + nameLen + extraLen + commentLen;
	}
	throw new Error(`归档中未找到 ${fileName}`);
}

function findZipEndOfCentralDirectory(zip: Buffer): number {
	const start = Math.max(0, zip.length - 65_557);
	for (let ptr = zip.length - 22; ptr >= start; ptr -= 1) {
		if (zip.readUInt32LE(ptr) === 0x06054b50) return ptr;
	}
	throw new Error("归档不是有效的 zip 文件");
}

function readCString(buffer: Buffer, start: number, length: number): string {
	const slice = buffer.subarray(start, start + length);
	const end = slice.indexOf(0);
	return slice.toString("utf8", 0, end === -1 ? slice.length : end);
}

function matches(entryName: string, fileName: string): boolean {
	const base = entryName.split("/").pop() ?? entryName;
	return base === fileName;
}
