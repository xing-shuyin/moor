import { inflateRawSync, gunzipSync, deflateRawSync } from "node:zlib";

/**
 * 纯 Node 零外部命令依赖的 ZIP / TAR(.gz) 读写器（专为安装版 SEA 二进制与跨平台设计）：
 * - 不调用系统 tar（避免 Windows Git Bash GNU tar 不支持 zip、盘符冒号被当作远端主机、或路径转义差异）；
 * - 支持 ZIP store(0) 与 deflate(8)（含数据描述符位 0x08 的流式 zip，通过中央目录解析）；
 * - 支持 TAR ustar 512 字节块与 GNU longname('L')、PAX('x') 扩展头；
 * - 严格防 Zip Slip：拒绝绝对路径、盘符、`..` 段、反斜杠逃逸与符号链接条目。
 */

export interface ArchiveEntry {
	name: string;
	data: Buffer;
	isDir: boolean;
}

const MAX_TOTAL_UNPACKED = 200 * 1024 * 1024; // 解压后总大小上限 200MB（防 zip bomb）
const MAX_ENTRIES = 10_000;

export function sanitizeEntryPath(rawName: string): string | null {
	const name = rawName.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!name || name.endsWith("/")) return name ? name.slice(0, -1) : null;
	if (name.startsWith("/") || /^[a-zA-Z]:/.test(name) || name.includes("\0")) {
		throw new Error(`Unsafe archive entry path: ${rawName}`);
	}
	const parts = name.split("/");
	if (parts.some((p) => p === "..")) throw new Error(`Unsafe archive entry path (.. traversal): ${rawName}`);
	const clean = parts.filter((p) => p && p !== ".").join("/");
	// 跳过 macOS 元数据与系统垃圾文件
	if (!clean || clean.startsWith("__MACOSX/") || clean.split("/").some((p) => p === ".DS_Store")) return null;
	return clean;
}

/** 解析 ZIP 缓冲区（优先扫描 End Of Central Directory 读中央目录，兼容数据描述符流式压缩）。 */
export function readZipEntries(buf: Buffer): ArchiveEntry[] {
	if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) {
		// 允许空 zip 以 EOCD 开头
		if (!(buf.length >= 22 && buf.readUInt32LE(buf.length - 22) === 0x06054b50)) {
			throw new Error("Not a valid ZIP archive");
		}
	}
	// 从尾部寻找 EOCD 签名 0x06054b50
	let eocdPos = -1;
	const minPos = Math.max(0, buf.length - 65557);
	for (let i = buf.length - 22; i >= minPos; i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocdPos = i;
			break;
		}
	}
	if (eocdPos < 0) throw new Error("Corrupt ZIP: End of Central Directory not found");

	const entryCount = buf.readUInt16LE(eocdPos + 10);
	const cdSize = buf.readUInt32LE(eocdPos + 12);
	let cdOffset = buf.readUInt32LE(eocdPos + 16);
	if (cdOffset + cdSize > buf.length) throw new Error("Corrupt ZIP: central directory out of bounds");

	const entries: ArchiveEntry[] = [];
	let totalBytes = 0;
	let ptr = cdOffset;
	for (let n = 0; n < entryCount; n++) {
		if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
			throw new Error("Corrupt ZIP: invalid central directory entry signature");
		}
		const flags = buf.readUInt16LE(ptr + 8);
		const method = buf.readUInt16LE(ptr + 10);
		const compSize = buf.readUInt32LE(ptr + 20);
		const nameLen = buf.readUInt16LE(ptr + 28);
		const extraLen = buf.readUInt16LE(ptr + 30);
		const commentLen = buf.readUInt16LE(ptr + 32);
		const externalAttrs = buf.readUInt32LE(ptr + 38);
		const localOffset = buf.readUInt32LE(ptr + 42);
		const rawName = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
		ptr += 46 + nameLen + extraLen + commentLen;

		if (flags & 0x1) throw new Error("Encrypted ZIP entries are not supported");
		const isDir = rawName.endsWith("/") || (externalAttrs & 0x10) !== 0;
		// 符号链接检测（Unix mode 高 16 位 S_IFLNK = 0o120000）
		const mode = (externalAttrs >>> 16) & 0xffff;
		if ((mode & 0xf000) === 0xa000) throw new Error(`Symlink entries are not allowed in plugin archives: ${rawName}`);

		const safe = sanitizeEntryPath(rawName);
		if (safe === null) continue;
		if (isDir) {
			entries.push({ name: safe, data: Buffer.alloc(0), isDir: true });
			continue;
		}
		if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
			throw new Error("Corrupt ZIP: invalid local header");
		}
		const localNameLen = buf.readUInt16LE(localOffset + 26);
		const localExtraLen = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + localNameLen + localExtraLen;
		const dataEnd = dataStart + compSize;
		if (dataEnd > buf.length) throw new Error("Corrupt ZIP: truncated entry data");
		const compressed = buf.subarray(dataStart, dataEnd);
		let data: Buffer;
		if (method === 0) data = Buffer.from(compressed);
		else if (method === 8) data = inflateRawSync(compressed);
		else throw new Error(`Unsupported ZIP compression method ${method} (only store/deflate supported)`);

		totalBytes += data.byteLength;
		if (totalBytes > MAX_TOTAL_UNPACKED || entries.length > MAX_ENTRIES) {
			throw new Error("Archive too large when unpacked (limit 200MB / 10,000 files)");
		}
		entries.push({ name: safe, data, isDir: false });
	}
	void cdOffset;
	return entries;
}

/** 解析 TAR 或 TAR.GZ 缓冲区（支持 ustar、GNU longname 'L' 与 PAX 'x' 路径扩展）。 */
export function readTarEntries(input: Buffer): ArchiveEntry[] {
	const isGz = input.length > 2 && input[0] === 0x1f && input[1] === 0x8b;
	const buf = isGz ? gunzipSync(input) : input;
	const out: ArchiveEntry[] = [];
	let offset = 0;
	let nextLongName: string | null = null;
	let nextPaxPath: string | null = null;
	let totalBytes = 0;

	while (offset + 512 <= buf.length) {
		const block = buf.subarray(offset, offset + 512);
		offset += 512;
		if (block.every((b) => b === 0)) break;
		const readStr = (start: number, len: number) => {
			const slice = block.subarray(start, start + len);
			const nul = slice.indexOf(0);
			return slice.toString("utf8", 0, nul >= 0 ? nul : slice.length).trim();
		};
		const sizeOctal = readStr(124, 12);
		const size = Number.parseInt(sizeOctal || "0", 8) || 0;
		const typeflag = String.fromCharCode(block[156] || 0);
		const dataEnd = offset + size;
		if (dataEnd > buf.length) throw new Error("Corrupt TAR: truncated data block");
		const rawBody = buf.subarray(offset, dataEnd);
		// 跳到下一块（512 对齐）
		offset = Math.ceil(dataEnd / 512) * 512;

		let name = readStr(0, 100);
		const prefix = readStr(345, 155);
		if (prefix) name = `${prefix}/${name}`;

		if (typeflag === "L") {
			nextLongName = rawBody.toString("utf8").replace(/\0+$/, "").replace(/\n$/, "");
			continue;
		}
		if (typeflag === "x") {
			// PAX 记录格式: "<len> key=value\n"
			const text = rawBody.toString("utf8");
			for (const line of text.split("\n")) {
				const sp = line.indexOf(" ");
				if (sp > 0 && line.slice(sp + 1).startsWith("path=")) {
					nextPaxPath = line.slice(sp + 6).trim();
				}
			}
			continue;
		}
		if (nextLongName) {
			name = nextLongName;
			nextLongName = null;
		}
		if (nextPaxPath) {
			name = nextPaxPath;
			nextPaxPath = null;
		}
		if (typeflag === "g" || typeflag === "K") continue;

		// 符号链接 (typeflag '2') / 硬链接 ('1') 拒绝，避免链接逃逸
		if (typeflag === "2" || typeflag === "1") {
			throw new Error(`Link entries are not allowed in plugin archives: ${name}`);
		}
		const safe = sanitizeEntryPath(name);
		if (safe === null) continue;
		if (typeflag === "5") {
			out.push({ name: safe, data: Buffer.alloc(0), isDir: true });
			continue;
		}
		// 仅接受普通文件 ('0' 或 '\0')
		if (typeflag !== "0" && typeflag !== "\0") continue;
		totalBytes += rawBody.byteLength;
		if (totalBytes > MAX_TOTAL_UNPACKED || out.length > MAX_ENTRIES) {
			throw new Error("Archive too large when unpacked (limit 200MB / 10,000 files)");
		}
		out.push({ name: safe, data: Buffer.from(rawBody), isDir: false });
	}
	return out;
}

/** 自动按魔数识别 ZIP / TAR / TAR.GZ。 */
export function readArchiveEntries(buf: Buffer): ArchiveEntry[] {
	if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return readZipEntries(buf);
	if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) return readTarEntries(buf);
	// 未压缩 tar（ustar magic 在 offset 257）
	if (buf.length > 262 && buf.toString("ascii", 257, 262) === "ustar") return readTarEntries(buf);
	throw new Error("Unsupported archive format: expected .zip, .tar.gz or .tgz");
}

/** 把目录文件打包为标准 ZIP（纯 Node deflateRawSync，零外部命令，跨平台 Windows/macOS/Linux/SEA 通用）。 */
export function createZipBuffer(files: Array<{ name: string; data: Buffer }>): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;
	const crcTable = buildCrcTable();

	for (const file of files) {
		const nameBuf = Buffer.from(file.name.replace(/\\/g, "/"), "utf8");
		const crc = crc32(file.data, crcTable);
		const comp = deflateRawSync(file.data);
		const localHeader = Buffer.alloc(30);
		localHeader.writeUInt32LE(0x04034b50, 0);
		localHeader.writeUInt16LE(20, 4);
		localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
		localHeader.writeUInt16LE(8, 8); // deflate
		localHeader.writeUInt16LE(0, 10);
		localHeader.writeUInt16LE(0, 12);
		localHeader.writeUInt32LE(crc, 14);
		localHeader.writeUInt32LE(comp.length, 18);
		localHeader.writeUInt32LE(file.data.length, 22);
		localHeader.writeUInt16LE(nameBuf.length, 26);
		localHeader.writeUInt16LE(0, 28);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(8, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(comp.length, 20);
		central.writeUInt32LE(file.data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);

		localParts.push(localHeader, nameBuf, comp);
		centralParts.push(central, nameBuf);
		offset += localHeader.length + nameBuf.length + comp.length;
	}

	const cdBuf = Buffer.concat(centralParts);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(files.length, 8);
	eocd.writeUInt16LE(files.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);
	return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildCrcTable(): Uint32Array {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
}

function crc32(buf: Buffer, table: Uint32Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
