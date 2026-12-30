/**
 * 断言清单：逐条打印 PASS/FAIL，失败不立即中断（便于一次看完所有问题），末尾汇总。
 */
export interface CheckResult {
	name: string;
	ok: boolean;
	extra?: unknown;
}

export class Checker {
	readonly results: CheckResult[] = [];
	/** 为 false 时不打印每一条（只在失败时打印） */
	verbose = true;

	check(name: string, ok: unknown, extra?: unknown): boolean {
		const passed = Boolean(ok);
		this.results.push({ name, ok: passed, extra });
		const detail = extra === undefined ? "" : ` — ${formatExtra(extra)}`;
		if (!passed || this.verbose) {
			console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail}`);
		}
		return passed;
	}

	/** 硬断言：失败直接抛错（会触发失败现场包）。 */
	assert(condition: unknown, message: string): asserts condition {
		if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
	}

	near(actual: number, expected: number, tolerance = 2): boolean {
		return Math.abs(actual - expected) <= tolerance;
	}

	get failures(): CheckResult[] {
		return this.results.filter((r) => !r.ok);
	}

	summary(): string {
		const total = this.results.length;
		const failed = this.failures.length;
		if (failed === 0) return total === 0 ? "OK (no check() entries; assert-style script passed)" : `ALL ${total} CHECKS PASSED`;
		return `${failed}/${total} CHECKS FAILED: ${this.failures.map((f) => f.name).join("; ")}`;
	}

	throwIfFailed(): void {
		if (this.failures.length > 0) throw new Error(this.summary());
	}
}

function formatExtra(extra: unknown): string {
	if (typeof extra === "string") return extra;
	try {
		const json = JSON.stringify(extra);
		return json.length > 800 ? `${json.slice(0, 800)}…` : json;
	} catch {
		return String(extra);
	}
}

export function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

export function near(actual: number, expected: number, tolerance = 2): boolean {
	return Math.abs(actual - expected) <= tolerance;
}
