import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** 模块级按文件路径串行队列：即使同一文件被多个 JsonFile 实例引用也不会互相覆盖。 */
const pathQueues = new Map<string, Promise<unknown>>();

const RENAME_RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAX_RENAME_RETRIES = 5;

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/** 原子 JSON 文件读写：进程内按路径串行队列 + 临时文件 rename（Windows 占用时重试）。 */
export class JsonFile<T> {
	constructor(
		private readonly path: string,
		private readonly fallback: T,
	) {}

	async read(): Promise<T> {
		try {
			const raw = await readFile(this.path, "utf8");
			return JSON.parse(raw) as T;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(this.fallback);
			throw err;
		}
	}

	write(value: T): Promise<void> {
		return this.enqueue(async () => {
			await this.writeAtomic(value);
		});
	}

	update(fn: (prev: T) => T | Promise<T>): Promise<T> {
		return this.enqueue(async () => {
			const next = await fn(await this.read());
			await this.writeAtomic(next);
			return next;
		});
	}

	private async writeAtomic(value: T): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		try {
			await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
			for (let attempt = 0; ; attempt++) {
				try {
					await rename(tmp, this.path);
					return;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code && RENAME_RETRYABLE.has(code) && attempt < MAX_RENAME_RETRIES) {
						await sleep(10 * (attempt + 1));
						continue;
					}
					throw err;
				}
			}
		} catch (err) {
			await unlink(tmp).catch(() => {});
			throw err;
		}
	}

	private enqueue<R>(fn: () => Promise<R>): Promise<R> {
		const key = resolve(this.path);
		const prev = pathQueues.get(key) ?? Promise.resolve();
		const next = prev.then(fn, fn);
		const tail: Promise<unknown> = next.catch(() => {});
		pathQueues.set(key, tail);
		void tail.finally(() => {
			if (pathQueues.get(key) === tail) pathQueues.delete(key);
		});
		return next;
	}
}
