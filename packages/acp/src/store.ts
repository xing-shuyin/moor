import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Small atomic JSON store with serialized writes (adapted from App's JsonFile pattern). */
export class JsonStore<T> {
	private queue: Promise<unknown> = Promise.resolve();

	constructor(
		readonly file: string,
		private readonly fallback: () => T,
	) {}

	async read(): Promise<T> {
		try {
			const raw = await readFile(this.file, "utf8");
			return JSON.parse(raw) as T;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return this.fallback();
			if (error instanceof SyntaxError) {
				await rename(this.file, `${this.file}.corrupt-${Date.now()}`).catch(() => {});
				return this.fallback();
			}
			throw error;
		}
	}

	async write(value: T): Promise<void> {
		const run = async () => {
			await mkdir(dirname(this.file), { recursive: true });
			const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
			await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
			await rename(tmp, this.file);
		};
		const next = this.queue.then(run, run);
		this.queue = next.catch(() => {});
		return next;
	}

	async flush(): Promise<void> {
		await this.queue.catch(() => {});
	}
}
