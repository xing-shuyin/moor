#!/usr/bin/env node
/**
 * Build Node.js Single Executable Applications (SEA) for Moor on one machine.
 *
 * Usage:
 *   node scripts/build-sea.mjs                    # current platform only
 *   node scripts/build-sea.mjs --all-platforms    # darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64
 *   node scripts/build-sea.mjs --targets linux-x64,darwin-arm64
 *
 * Options:
 *   --skip-web-build   Reuse existing apps/web/dist
 *   --out-dir <dir>    Output directory (default: dist)
 *   --skip-smoke       Do not execute smoke check on current-platform binary
 *   --node-version vX  Node runtime version to download for foreign targets (default: current process version)
 *
 * Output:
 *   dist/moor-<platform>-<arch>[.exe]
 *   dist/SHA256SUMS
 *
 * Cross-building notes:
 *   postject is pure JS/WASM and injects blobs into ELF/Mach-O/PE regardless of host OS.
 *   Business code is pure JS + built-in node:sqlite (no native addons inside the SEA blob).
 *   node-pty (local terminal PTY) is loaded externally, so its JS + the platform prebuild
 *   (pty.node / spawn-helper / conpty) is embedded per target and extracted at runtime
 *   (see apps/server/src/runtime-sea.ts). One blob per platform-arch, because prebuilds differ.
 *   macOS binaries built on non-mac hosts are ad-hoc re-signed by install.sh after download.
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** All supported prebuilt target matrix entries. */
const TARGET_MATRIX = [
	{ platform: "darwin", arch: "arm64" },
	{ platform: "darwin", arch: "x64" },
	{ platform: "linux", arch: "x64" },
	{ platform: "linux", arch: "arm64" },
	{ platform: "win32", arch: "x64" },
];

function parseArgs(argv) {
	const opts = {
		skipWebBuild: false,
		outDir: path.join(ROOT, "dist"),
		skipSmoke: false,
		allPlatforms: false,
		targets: null,
		nodeVersion: process.versions.node,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--skip-web-build") opts.skipWebBuild = true;
		else if (arg === "--all-platforms") opts.allPlatforms = true;
		else if (arg === "--targets") opts.targets = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
		else if (arg === "--node-version") opts.nodeVersion = argv[++i];
		else if (arg === "--out-dir") opts.outDir = path.resolve(argv[++i]);
		else if (arg === "--skip-smoke") opts.skipSmoke = true;
		else if (arg === "--help" || arg === "-h") {
			console.log("Usage: node scripts/build-sea.mjs [--all-platforms | --targets linux-x64,darwin-arm64] [--skip-web-build] [--out-dir <dir>] [--skip-smoke]");
			process.exit(0);
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return opts;
}

function run(cmd, args, options = {}) {
	execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...options });
}

function collectFiles(dir, base = dir) {
	const out = [];
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectFiles(full, base));
		else out.push(path.relative(base, full).split(path.sep).join("/"));
	}
	return out.sort();
}

/**
 * Collect node-pty package files for a target: the pure-JS loader (lib/*.js) plus the
 * matching prebuild (pty.node / spawn-helper / conpty) — extracted at runtime so the
 * installed binary has a working local terminal without npm or build tools.
 */
function collectPtyAssets(entry) {
	const pkgDir = path.join(ROOT, "node_modules", "node-pty");
	const assets = {};
	if (!fs.existsSync(path.join(pkgDir, "package.json"))) {
		console.warn("[sea] node-pty not installed — local terminal will be unavailable in the built binary.");
		return assets;
	}
	assets["pty/package.json"] = path.join(pkgDir, "package.json");
	const libDir = path.join(pkgDir, "lib");
	for (const rel of collectFiles(libDir)) {
		// *.test.js pulls dev-only deps (ps-list), *.map/*.d.ts are dead weight in the blob.
		if (!rel.endsWith(".js") || rel.endsWith(".test.js")) continue;
		assets[`pty/lib/${rel}`] = path.join(libDir, rel);
	}
	const prebuildKey = `${entry.platform}-${entry.arch}`;
	const prebuildDir = path.join(pkgDir, "prebuilds", prebuildKey);
	const prebuilds = collectFiles(prebuildDir);
	if (!prebuilds.length) {
		console.warn(`[sea] node-pty has no prebuild for ${prebuildKey} — local terminal will need a system build.`);
	}
	for (const rel of prebuilds) {
		if (rel.endsWith(".pdb") || rel.endsWith(".map")) continue;
		assets[`pty/prebuilds/${prebuildKey}/${rel}`] = path.join(prebuildDir, rel);
	}
	return assets;
}

function postjectCliPath() {
	const cli = path.join(ROOT, "node_modules", "postject", "dist", "cli.js");
	if (!fs.existsSync(cli)) throw new Error("postject not found. Run `npm install` first.");
	return cli;
}

function findNodeBinaryInTree(dir, platform) {
	if (!fs.existsSync(dir)) return null;
	const name = platform === "win32" ? "node.exe" : "node";
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isFile() && entry.name === name) return full;
		if (entry.isDirectory()) {
			// Skip headers/doc folders for speed, node is near root/bin
			if (["include", "lib", "share", "docs"].includes(entry.name)) continue;
			const found = findNodeBinaryInTree(full, platform);
			if (found) return found;
		}
	}
	return null;
}

function find7z() {
	for (const cmd of ["7z", "7za"]) {
		const check = spawnSync(cmd, ["--help"], { stdio: "ignore" });
		if (!check.error && check.status === 0) return cmd;
	}
	return null;
}

async function downloadNodeRuntime(entry, nodeVersion, cacheRoot) {
	const version = nodeVersion.startsWith("v") ? nodeVersion : `v${nodeVersion}`;
	const osTag = entry.platform === "darwin" ? "darwin" : entry.platform === "win32" ? "win" : "linux";
	// Official archive stem: node-vX.Y.Z-<os>-<arch>
	const stem = `node-${version}-${osTag}-${entry.arch}`;
	const isWinZip = entry.platform === "win32";
	const ext = isWinZip ? ".zip" : ".tar.gz";
	const archiveName = `${stem}${ext}`;
	const distBase = (process.env.MOOR_NODE_DIST_URL || "https://nodejs.org/dist").replace(/\/+$/, "");
	const archiveUrl = `${distBase}/${version}/${archiveName}`;
	const cacheDir = path.join(cacheRoot, `${version}-${entry.platform}-${entry.arch}`);

	const cachedBin = findNodeBinaryInTree(cacheDir, entry.platform);
	if (cachedBin && fs.existsSync(cachedBin)) {
		return cachedBin;
	}
	fs.rmSync(cacheDir, { recursive: true, force: true });
	fs.mkdirSync(cacheDir, { recursive: true });
	const archivePath = path.join(cacheDir, archiveName);

	console.log(`[sea] Downloading ${archiveUrl} ...`);
	const res = await fetch(archiveUrl);
	if (!res.ok) throw new Error(`Failed to download ${archiveUrl}: HTTP ${res.status}`);
	fs.writeFileSync(archivePath, Buffer.from(await res.arrayBuffer()));

	// POSIX-style forward slashes + --force-local prevent GNU tar from treating "D:" as a remote host.
	const posix = (p) => p.split(path.sep).join("/");
	if (isWinZip) {
		const sevenZip = find7z();
		if (sevenZip) {
			run(sevenZip, ["x", posix(archivePath), `-o${posix(cacheDir)}`, "-y"]);
		} else if (process.platform === "win32") {
			// Use Windows built-in tar (bsdtar) which supports zip archives.
			run("tar", ["-xf", posix(archivePath), "-C", posix(cacheDir)]);
		} else {
			run("unzip", ["-q", posix(archivePath), "-d", posix(cacheDir)]);
		}
	} else {
		run("tar", ["--force-local", "-xzf", posix(archivePath), "-C", posix(cacheDir)]);
	}
	fs.rmSync(archivePath, { force: true });

	const binPath = findNodeBinaryInTree(cacheDir, entry.platform);
	if (!binPath) throw new Error(`Could not find node binary inside ${archiveName}`);
	return binPath;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const major = Number(process.versions.node.split(".")[0]);
	if (major < 26) {
		throw new Error(`Building SEA requires Node.js >= 26 (current: ${process.versions.node}).`);
	}

	let targets;
	if (opts.targets) {
		targets = opts.targets.map((spec) => {
			const found = TARGET_MATRIX.find((t) => `${t.platform}-${t.arch}` === spec);
			if (!found) throw new Error(`Unsupported target "${spec}". Supported: ${TARGET_MATRIX.map((t) => `${t.platform}-${t.arch}`).join(", ")}`);
			return found;
		});
	} else if (opts.allPlatforms) {
		targets = TARGET_MATRIX;
	} else {
		targets = [{ platform: process.platform, arch: process.arch, nodeKey: `${process.platform}-${process.arch}` }];
	}

	if (!opts.skipWebBuild || !fs.existsSync(path.join(ROOT, "apps", "web", "dist", "index.html"))) {
		console.log("[sea] Building web frontend...");
		const viteCli = path.join(ROOT, "node_modules", "vite", "bin", "vite.js");
		run(process.execPath, [viteCli, "build", "--config", "apps/web/vite.config.ts"]);
	}

	const stageDir = path.join(ROOT, ".tmp", "sea-build");
	const nodeCacheDir = path.join(ROOT, ".tmp", "sea-node-cache");
	fs.rmSync(stageDir, { recursive: true, force: true });
	fs.mkdirSync(stageDir, { recursive: true });
	fs.mkdirSync(opts.outDir, { recursive: true });

	const bundlePath = path.join(stageDir, "server.cjs");
	console.log("[sea] Bundling server (CJS, external native node-pty)...");
	const result = await esbuild.build({
		entryPoints: [path.join(ROOT, "apps", "server", "src", "main.ts")],
		bundle: true,
		platform: "node",
		target: "node26",
		format: "cjs",
		outfile: bundlePath,
		external: ["node-pty", "*.node"],
		logLevel: "warning",
		define: {
			"import.meta.url": "__MOOR_IMPORT_META_URL__",
			"import.meta.dirname": "__MOOR_IMPORT_META_DIRNAME__",
		},
		banner: {
			js: [
				'const __MOOR_IMPORT_META_URL__ = require("node:url").pathToFileURL(process.execPath).href;',
				'const __MOOR_IMPORT_META_DIRNAME__ = require("node:path").dirname(process.execPath);',
			].join("\n"),
		},
	});
	if (result.warnings.length) console.warn(`[sea] esbuild warnings: ${result.warnings.length}`);

	const assets = {
		"acp/delegate-mcp.mjs": path.join(ROOT, "packages", "acp", "src", "delegate-mcp.mjs"),
		"acp/chat-bridge-mcp.mjs": path.join(ROOT, "packages", "acp", "src", "chat-bridge-mcp.mjs"),
		"docs/plugin-development.md": path.join(ROOT, "docs", "plugin-development.md"),
	};
	const webDist = path.join(ROOT, "apps", "web", "dist");
	for (const rel of collectFiles(webDist)) {
		assets[`web/${rel}`] = path.join(webDist, rel);
	}

	// One blob per platform-arch: the embedded node-pty prebuild differs per target.
	const blobCache = new Map();
	const ensureBlob = (entry) => {
		const key = `${entry.platform}-${entry.arch}`;
		const cached = blobCache.get(key);
		if (cached) return cached;
		const targetAssets = { ...assets, ...collectPtyAssets(entry) };
		const blobPath = path.join(stageDir, `sea-prep-${key}.blob`);
		const seaConfig = {
			main: bundlePath,
			output: blobPath,
			assets: targetAssets,
			disableExperimentalSEAWarning: true,
			useCodeCache: false,
		};
		const seaConfigPath = path.join(stageDir, `sea-config-${key}.json`);
		fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2));
		console.log(`[sea] Generating SEA blob for ${key}...`);
		run(process.execPath, ["--experimental-sea-config", seaConfigPath]);
		blobCache.set(key, blobPath);
		return blobPath;
	};

	const sums = [];
	const pjCli = postjectCliPath();

	for (const entry of targets) {
		const seaBlobPath = ensureBlob(entry);
		const isCurrent = entry.platform === process.platform && entry.arch === process.arch;
		const ext = entry.platform === "win32" ? ".exe" : "";
		const outName = `moor-${entry.platform}-${entry.arch}${ext}`;
		const outPath = path.join(opts.outDir, outName);

		let runtimeBin;
		if (isCurrent) {
			runtimeBin = process.execPath;
		} else {
			runtimeBin = await downloadNodeRuntime(entry, opts.nodeVersion, nodeCacheDir);
		}

		fs.copyFileSync(runtimeBin, outPath);
		fs.chmodSync(outPath, 0o755);

		console.log(`[sea] Injecting blob into ${outName}...`);
		const pjArgs = [
			outPath,
			"NODE_SEA_BLOB",
			seaBlobPath,
			"--sentinel-fuse",
			"NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
		];
		// Node's official SEA docs require segment "NODE_SEA" on macOS (Node looks it up via getsectdata("NODE_SEA", "__NODE_SEA_BLOB")).
		// Using postject's default "__POSTJECT" passes IsSingleExecutable() but crashes at startup with:
		//   Assertion failed: (magic) == (kMagic) in SeaDeserializer::Read().
		if (entry.platform === "darwin") pjArgs.push("--macho-segment-name", "NODE_SEA");
		run(process.execPath, [pjCli, ...pjArgs]);

		if (entry.platform === "darwin" && process.platform === "darwin") {
			run("codesign", ["--sign", "-", "--force", "--preserve-metadata=entitlements,requirements,flags,runtime", outPath]);
		} else if (entry.platform === "darwin") {
			console.log(`[sea] Note: ${outName} cross-built on non-macOS host — run \`codesign --sign - --force ${outPath}\` on macOS before executing.`);
		}

		const hash = crypto.createHash("sha256").update(fs.readFileSync(outPath)).digest("hex");
		sums.push(`${hash}  ${outName}`);
		console.log(`[sea] ${outName} sha256=${hash}`);

		if (!opts.skipSmoke && isCurrent) {
			const smoke = spawnSync(outPath, ["--version"], { encoding: "utf8", timeout: 20000 });
			if (smoke.status !== 0) {
				throw new Error(`SEA smoke check failed for ${outName}: ${smoke.stderr || smoke.stdout}`);
			}
			console.log(`[sea] Smoke check ok (${(smoke.stdout || "").trim()})`);
		}
	}

	fs.writeFileSync(path.join(opts.outDir, "SHA256SUMS"), `${sums.join("\n")}\n`);
	fs.rmSync(stageDir, { recursive: true, force: true });
	console.log(`[sea] Done (${targets.length} target${targets.length > 1 ? "s" : ""}) -> ${opts.outDir}`);
}

main().catch((err) => {
	console.error("[sea] Failed:", err);
	process.exit(1);
});
