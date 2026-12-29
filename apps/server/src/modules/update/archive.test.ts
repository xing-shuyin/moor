import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { extractFromArchive } from "./archive.js";

/** 构造单文件 tar.gz（只写一个 ustar 头部 + 数据块）。 */
function buildTarGz(entryName: string, content: Buffer): Buffer {
	const header = Buffer.alloc(512);
	header.write(entryName, 0, 100, "utf8");
	header.write("0000644\0", 100, 8, "utf8"); // mode
	header.write("0000000\0", 108, 8, "utf8"); // uid
	header.write("0000000\0", 116, 8, "utf8"); // gid
	header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
	header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "utf8");
	header.write("        ", 148, 8, "utf8"); // checksum 占位
	header.write("0", 156, 1, "utf8"); // typeflag: 普通文件
	header.write("ustar\0", 257, 6, "utf8");
	let sum = 0;
	for (const byte of header) sum += byte;
	header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");

	const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
	const end = Buffer.alloc(1024);
	return gzipSync(Buffer.concat([header, content, padding, end]));
}

/** 构造单文件 zip（stored，不压缩）。 */
function buildZip(entryName: string, content: Buffer): Buffer {
	const nameBytes = Buffer.from(entryName, "utf8");
	const local = Buffer.alloc(30 + nameBytes.length);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4); // version needed
	local.writeUInt16LE(0, 8); // method: stored
	local.writeUInt32LE(content.length, 18);
	local.writeUInt32LE(content.length, 22);
	local.writeUInt16LE(nameBytes.length, 26);
	nameBytes.copy(local, 30);
	const data = Buffer.concat([local, content]);

	const central = Buffer.alloc(46 + nameBytes.length);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0, 10); // method: stored
	central.writeUInt32LE(content.length, 20);
	central.writeUInt32LE(content.length, 24);
	central.writeUInt16LE(nameBytes.length, 28);
	central.writeUInt32LE(0, 42); // local header offset
	nameBytes.copy(central, 46);

	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8); // entries on this disk
	eocd.writeUInt16LE(1, 10); // total entries
	eocd.writeUInt32LE(central.length, 12);
	eocd.writeUInt32LE(data.length, 16); // central directory offset

	return Buffer.concat([data, central, eocd]);
}

describe("extractFromArchive", () => {
	it("从 tar.gz 中取出目标二进制", () => {
		const payload = Buffer.from("fake-moor-binary");
		const archive = buildTarGz("moor-darwin-arm64", payload);
		expect(extractFromArchive("moor-darwin-arm64.tar.gz", archive, "moor-darwin-arm64").toString()).toBe("fake-moor-binary");
	});

	it("从 zip 中取出目标二进制", () => {
		const payload = Buffer.from("fake-moor-windows-binary");
		const archive = buildZip("moor-win32-x64.exe", payload);
		expect(extractFromArchive("moor-win32-x64.zip", archive, "moor-win32-x64.exe").toString()).toBe("fake-moor-windows-binary");
	});

	it("未压缩二进制原样返回", () => {
		const payload = Buffer.from("raw-binary");
		expect(extractFromArchive("moor-linux-x64", payload, "moor-linux-x64").toString()).toBe("raw-binary");
	});

	it("归档中缺少目标文件时报错", () => {
		const archive = buildTarGz("other-file", Buffer.from("x"));
		expect(() => extractFromArchive("moor-darwin-arm64.tar.gz", archive, "moor-darwin-arm64")).toThrow(/未找到/);
	});
});
