import { existsSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { applySchema } from "./schema.js";

/** Thin synchronous wrapper around one node:sqlite connection with prepared-statement cache + transactions. */
export class AppDatabase {
	private readonly statements = new Map<string, StatementSync>();
	private closed = false;

	constructor(
		readonly raw: DatabaseSync,
		readonly dataDir: string,
		readonly path: string,
	) {}

	prepare(sql: string): StatementSync {
		let statement = this.statements.get(sql);
		if (!statement) {
			statement = this.raw.prepare(sql);
			this.statements.set(sql, statement);
		}
		return statement;
	}

	exec(sql: string): void {
		this.raw.exec(sql);
	}

	/** Run a write transaction (`BEGIN IMMEDIATE`); rollback on any exception. */
	transaction<T>(fn: () => T): T {
		this.raw.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.raw.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				this.raw.exec("ROLLBACK");
			} catch {}
			throw error;
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		try {
			this.raw.exec("PRAGMA optimize");
			this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		} catch {}
		try {
			this.raw.close();
		} catch {}
		this.statements.clear();
	}
}

export interface OpenSqliteOptions {
	readonly create?: boolean;
}

/** Open a app SQLite database file with production PRAGMAs and schema migration. */
export function openSqliteDatabase(path: string, options: OpenSqliteOptions = {}): AppDatabase {
	if (!options.create && !existsSync(path)) {
		throw new Error(`app database does not exist: ${path}`);
	}
	const raw = new DatabaseSync(path);
	try {
		raw.exec("PRAGMA journal_mode = WAL");
		raw.exec("PRAGMA synchronous = NORMAL");
		raw.exec("PRAGMA foreign_keys = ON");
		raw.exec("PRAGMA busy_timeout = 5000");
		raw.exec("PRAGMA temp_store = MEMORY");
		raw.exec("PRAGMA cache_size = -65536");
		raw.exec("PRAGMA mmap_size = 268435456");
		raw.exec("PRAGMA wal_autocheckpoint = 1000");
		raw.exec("PRAGMA trusted_schema = OFF");
		applySchema(raw);
		const dataDir = join(path, "..");
		return new AppDatabase(raw, dataDir, path);
	} catch (error) {
		try {
			raw.close();
		} catch {}
		throw error;
	}
}

export function createSqliteDatabaseAt(path: string): AppDatabase {
	mkdirSync(join(path, ".."), { recursive: true });
	return openSqliteDatabase(path, { create: true });
}

/** In-memory database for unit tests / pure repository tests. */
export function openMemoryDatabase(): AppDatabase {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	applySchema(raw);
	return new AppDatabase(raw, ":memory:", ":memory:");
}
