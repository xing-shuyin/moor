import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sdkPath = resolve(root, "packages/plugin-sdk/src/index.ts");

// 单文件自包含 ESM bundle：内联 plugin-sdk（仅类型与 identity 辅助函数），无需外部依赖。
await build({
	entryPoints: [resolve(root, "examples/plugins/hello-tools/src/server.ts")],
	outfile: resolve(root, "examples/plugins/hello-tools/server.mjs"),
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node20",
	logLevel: "info",
	alias: { "@app/plugin-sdk": sdkPath },
});

await build({
	entryPoints: [resolve(root, "examples/plugins/hello-panel/src/client.ts")],
	outfile: resolve(root, "examples/plugins/hello-panel/client.mjs"),
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2022",
	logLevel: "info",
	alias: { "@app/plugin-sdk": sdkPath },
});

console.log("[examples/plugins] built hello-tools/server.mjs and hello-panel/client.mjs");
