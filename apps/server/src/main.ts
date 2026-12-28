import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { APP_VERSION, parseCli, usageText } from "./config.js";
import { configureAppName } from "./identity.js";
import { appDbPath, openAppDatabase } from "./infra/db/index.js";
import { InstanceLockError, inspectInstance } from "./infra/lock.js";
import { startApp } from "./start-app.js";
import type { AppConfig } from "./config.js";
import { applyGlobalExecEnv } from "./infra/exec-env.js";
import { getSeaApi, prepareSeaAssets } from "./runtime-sea.js";

async function main(): Promise<void> {
	applyGlobalExecEnv();
	const sea = getSeaApi();
	if (sea) {
		// Extract embedded frontend/delegate assets before loadConfig resolves paths.
		const preDataDir = process.env.APP_DATA_DIR?.trim() || join(process.cwd(), "data");
		prepareSeaAssets(sea, preDataDir);
	}
	const cli = parseCli();
	if (sea) {
		prepareSeaAssets(sea, cli.config.dataDir);
	}
	process.env.APP_PLUGINS_DIR = cli.config.pluginsDir;
	configureAppName(cli.config.appName);
	if (cli.help) {
		console.log(usageText(cli.config.appName));
		return;
	}
	if (cli.version) {
		console.log(APP_VERSION);
		return;
	}
	if (cli.command === "status") {
		const status = await inspectInstance(cli.config.dataDir);
		console.log(JSON.stringify(status, null, 2));
		if (!status.running) process.exitCode = 1;
		return;
	}
	if (cli.command === "migrate") {
		const { db, migrated } = openAppDatabase(cli.config.dataDir);
		const count = (sql: string) => Number((db.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0);
		console.log(
			JSON.stringify(
				{
					migrated,
					database: db.path,
					conversations: count("SELECT COUNT(*) AS c FROM conversations"),
					entries: count("SELECT COUNT(*) AS c FROM transcript_entries"),
					blobs: count("SELECT COUNT(*) AS c FROM blobs"),
				},
				null,
				2,
			),
		);
		db.close();
		return;
	}
	if (cli.command === "backup") {
		const dbPath = appDbPath(cli.config.dataDir);
		if (!existsSync(dbPath)) {
			console.error(`[app] no SQLite database found at ${dbPath}`);
			process.exitCode = 1;
			return;
		}
		const outDir = join(cli.config.dataDir, "backups");
		mkdirSync(outDir, { recursive: true });
		const out = join(outDir, `${cli.config.appName}-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
		const { db } = openAppDatabase(cli.config.dataDir, { migrate: false });
		try {
			db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
		} finally {
			db.close();
		}
		console.log(out);
		return;
	}
	const config = cli.config;
	try {
		const handle = await startApp({ config });
		const { baseUrl } = handle;
		console.log(`[app] server listening on ${baseUrl}`);
		console.log(`[app] data dir: ${handle.dataDir}`);
		let shuttingDown = false;
		const onSignal = () => {
			if (shuttingDown) return;
			shuttingDown = true;
			void handle.close().finally(() => process.exit(0));
			setTimeout(() => process.exit(0), 1500).unref();
		};
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
	} catch (error) {
		if (error instanceof InstanceLockError) {
			console.error(`[app] ${error.message}`);
			process.exitCode = 1;
			return;
		}
		throw error;
	}
}

main().catch((error) => {
	console.error("[app] failed to start:", error);
	process.exit(1);
});
