import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { appName, legacyAppNames } from "../../identity.js";
import { createSqliteDatabaseAt, openSqliteDatabase, type AppDatabase } from "./database.js";
import { hasLegacyData, migrateLegacyData } from "./migrate-legacy.js";
import { TranscriptRepository } from "./transcript-repository.js";

/** Version of persisted derived conversation stats; bump to recompute existing rows on next open. */
const DERIVED_STATS_VERSION = "2";

/** One-time repair of persisted summary/stats (e.g. after fixing the output-speed formula). */
function repairDerivedStats(db: AppDatabase): void {
	const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'derived_stats_version'").get() as { value?: string } | undefined;
	if (row?.value === DERIVED_STATS_VERSION) return;
	const ids = db.prepare("SELECT id FROM conversations WHERE kind = 'main' OR kind IS NULL").all() as Array<{ id: string }>;
	const repo = new TranscriptRepository(db);
	db.transaction(() => {
		for (const { id } of ids) repo.refreshConversationDerived(id);
		db.prepare(
			"INSERT INTO schema_meta(key, value) VALUES ('derived_stats_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
		).run(DERIVED_STATS_VERSION);
	});
}

export { AppDatabase, openMemoryDatabase } from "./database.js";
export type { StatementSync } from "node:sqlite";

/** File name of the SQLite database for the configured app name. */
export function appDbFilename(name: string = appName()): string {
	return `${name}.db`;
}

export function appDbPath(dataDir: string, name: string = appName()): string {
	return join(dataDir, appDbFilename(name));
}

/**
 * Use an older release's database if the current one does not exist yet.
 * Returns the path that should be opened (possibly the legacy path when the
 * rename fails, e.g. because another process still has it open).
 */
function resolveDatabasePath(dataDir: string): string {
	const dbPath = appDbPath(dataDir);
	if (existsSync(dbPath)) return dbPath;
	for (const legacy of legacyAppNames()) {
		const legacyPath = join(dataDir, `${legacy}.db`);
		if (!existsSync(legacyPath)) continue;
		try {
			renameSync(legacyPath, dbPath);
			for (const suffix of ["-wal", "-shm"]) {
				if (existsSync(`${legacyPath}${suffix}`)) renameSync(`${legacyPath}${suffix}`, `${dbPath}${suffix}`);
			}
			return dbPath;
		} catch {
			return legacyPath;
		}
	}
	return dbPath;
}

export interface OpenAppDatabaseResult {
	readonly db: AppDatabase;
	readonly migrated: boolean;
}

/**
 * Open `data/app.db`. If no database exists yet but legacy JSON/JSONL files are present, runs the
 * one-time transactional migration into a temp database first, archives the legacy files and atomically
 * renames the migrated database into place.
 */
export function openAppDatabase(dataDir: string, options: { migrate?: boolean } = {}): OpenAppDatabaseResult {
	const dbPath = resolveDatabasePath(dataDir);
	let migrated = false;
	if (!existsSync(dbPath)) {
		if (options.migrate !== false && hasLegacyData(dataDir)) {
			migrateLegacyData(dataDir, dbPath);
			migrated = true;
		} else {
			const db = createSqliteDatabaseAt(dbPath);
			repairDerivedStats(db);
			return { db, migrated: false };
		}
	}
	const db = openSqliteDatabase(dbPath, { create: true });
	repairDerivedStats(db);
	return { db, migrated };
}
