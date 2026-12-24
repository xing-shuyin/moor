import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AutoCheck, AutoCheckFailureReason, AutoCheckResult } from "@app/protocol";
import { decodeExecOutput } from "@app/engine";
import { applyGlobalExecEnv, execEnv } from "../../../infra/exec-env.js";
import { resolveLocalShell } from "../../workspaces/local-fs.js";
import { pathMatchesGlob } from "../pure/delivery-risk.js";
import { readInside } from "./shadow.js";

/**
 * Mechanical check runner used by the auto loop (host-authoritative) and by the `run_checks` tool.
 * - `cmd`: runs in the shadow root via the same POSIX shell the bash tool uses, with hard timeout,
 *   the full process environment (only CI=1 is added), deny list and structured result parsing (reporter JSON
 *   test counts or an exact success marker). Exit code 0 alone is never enough.
 * - `expect`: static assertion on a file inside the shadow root.
 */

export const DEFAULT_CHECK_TIMEOUT_MS = 180_000;
const MAX_CHECK_TIMEOUT_MS = 600_000;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

/**
 * Version of how a raw check outcome is interpreted into an AutoCheckResult (reporter parsing, failure
 * classification). It is folded into the authoritative check cache key, so changing this logic must bump
 * this constant or old cached results (e.g. a zero_tests verdict from before suite failures were told apart)
 * would be replayed instead of re-run.
 */
export const CHECK_RESULT_SEMANTICS_VERSION = 2;

function firstOutputLine(outcome: Pick<ExecOutcome, "stdout" | "stderr">): string {
	for (const text of [outcome.stderr, outcome.stdout]) {
		for (const line of text.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			return trimmed.length > 180 ? `${trimmed.slice(0, 180)}…` : trimmed;
		}
	}
	return "";
}

import { screenCheckCommand } from "../pure/check-screen.js";
export { CHECK_DENY_RULES, screenCheckCommand, type CheckDenyRule } from "../pure/check-screen.js";

export interface ExecOutcome {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
}

export interface CheckExecutorIO {
	exec(command: string, opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<ExecOutcome>;
	readFile(root: string, relPath: string): Promise<{ ok: true; text: string } | { ok: false; reason: "missing" | "outside" }>;
}

/**
 * Env passed to check commands: exactly the process/global environment App itself received (the same
 * environment bash/terminal/executor/ACP/MCP/background tasks inherit), plus CI=1 so tools stay non-interactive.
 * No per-language allowlist and no filtering: if a tool works from the user's global environment, it works here too.
 */
export function buildCheckEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return execEnv({ ci: true }, source);
}

function killTree(child: ReturnType<typeof spawn>): void {
	if (!child.pid) {
		try {
			child.kill();
		} catch {}
		return;
	}
	if (process.platform === "win32") {
		// Windows: the shell spawns node as a grandchild; taskkill /T is the only reliable tree kill.
		try {
			spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
		} catch {}
		try {
			child.kill();
		} catch {}
	} else {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
	}
}

/** Default executor: real subprocess through the same shell resolution as the bash tool. */
export async function execCheckCommand(
	command: string,
	opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<ExecOutcome> {
	const shell = resolveLocalShell();
	if (!shell) {
		return {
			exitCode: -1,
			stdout: "",
			stderr: "No POSIX shell available (install Git for Windows or set APP_SHELL); check was not executed.",
			timedOut: false,
			aborted: false,
		};
	}
	const spec = shell(command);
	if (!spec) return { exitCode: -1, stdout: "", stderr: "No shell available for this command.", timedOut: false, aborted: false };
	if (opts.signal?.aborted) return { exitCode: -1, stdout: "", stderr: "", timedOut: false, aborted: true };

	return new Promise<ExecOutcome>((resolvePromise) => {
		const child = spawn(spec.file, [...spec.args], {
			cwd: opts.cwd,
			// Always make the Node binary running App reachable from checks, even when the server was
			// started without the user's shell PATH (fnm/nvm/desktop shortcut). Fixes exit 127 on node/npm/npx.
			env: applyGlobalExecEnv(buildCheckEnv()),
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		let stdout: Buffer = Buffer.alloc(0);
		let stderr: Buffer = Buffer.alloc(0);
		let timedOut = false;
		let aborted = false;
		let settled = false;
		const append = (current: Buffer, chunk: Buffer): Buffer => {
			const combined = Buffer.concat([current, chunk]);
			return combined.length <= MAX_CAPTURE_BYTES ? combined : combined.subarray(combined.length - MAX_CAPTURE_BYTES);
		};
		child.stdout.on("data", (chunk: Buffer) => {
			stdout = append(stdout, chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = append(stderr, chunk);
		});
		const timer = setTimeout(() => {
			timedOut = true;
			killTree(child);
		}, opts.timeoutMs);
		const onAbort = () => {
			aborted = true;
			killTree(child);
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		const finish = (exitCode: number, extraError?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			const out = decodeExecOutput(stdout);
			let err = decodeExecOutput(stderr);
			if (extraError) err = err ? `${err}\n${extraError}` : extraError;
			resolvePromise({ exitCode, stdout: out, stderr: err, timedOut, aborted });
		};
		child.on("error", (error) => finish(-1, error.message));
		child.on("close", (code) => finish(typeof code === "number" ? code : -1));
	});
}

export interface ParsedReporter {
	total: number;
	passed: number;
	failed: number;
	failing: string[];
	/** Test files that failed to load/collect (import errors, syntax errors) rather than assertions failing. */
	suiteFailures: number;
	firstSuiteError?: string;
}

function tryParseReporter(candidate: string): ParsedReporter | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const obj = parsed as Record<string, unknown>;
	if (typeof obj.numTotalTests !== "number" || typeof obj.numPassedTests !== "number") return null;
	const failing: string[] = [];
	const failed = typeof obj.numFailedTests === "number" ? obj.numFailedTests : 0;
	// A suite that failed before any test ran (module resolution, syntax, import errors) reports
	// numTotalTests=0 with a failed suite message. That is a baseline-red signal, not an empty run.
	let suiteFailures = typeof obj.numFailedTestSuites === "number" ? Math.max(0, Math.round(obj.numFailedTestSuites)) : 0;
	let firstSuiteError: string | undefined;
	if (Array.isArray(obj.testResults)) {
		for (const fileResult of obj.testResults) {
			if (typeof fileResult !== "object" || fileResult === null) continue;
			const fileObj = fileResult as Record<string, unknown>;
			const message = typeof fileObj.message === "string" ? fileObj.message.trim() : "";
			const assertions = fileObj.assertionResults;
			if (message && (!Array.isArray(assertions) || assertions.length === 0)) {
				if (!firstSuiteError) firstSuiteError = message.split(/\r?\n/)[0]!.slice(0, 300);
				if (typeof obj.numFailedTestSuites !== "number") suiteFailures += 1;
			}
			if (!Array.isArray(assertions)) continue;
			for (const assertion of assertions) {
				if (typeof assertion !== "object" || assertion === null) continue;
				const a = assertion as Record<string, unknown>;
				if (a.status !== "failed") continue;
				const name = [a.fullName, a.title, a.ancestorTitles].map((v) => (typeof v === "string" ? v : Array.isArray(v) ? v.join(" > ") : "")).find(Boolean);
				if (name) failing.push(String(name).trim());
			}
		}
	}
	return {
		total: Math.max(0, Math.round(obj.numTotalTests)),
		passed: Math.max(0, Math.round(obj.numPassedTests)),
		failed: Math.max(0, Math.round(failed)),
		failing,
		suiteFailures,
		...(firstSuiteError ? { firstSuiteError } : {}),
	};
}

export interface ParsedAssertions {
	assertions: number;
	passed: number;
	failed: number;
}

/** Parse the last `APP_CHECK_RESULT {json}` stdout line used by the `assertions` reporter. */
export function parseAssertionsOutput(stdout: string): ParsedAssertions | null {
	const prefix = "APP_CHECK_RESULT ";
	let last: string | null = null;
	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.startsWith(prefix)) last = trimmed.slice(prefix.length).trim();
	}
	if (!last) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(last);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const obj = parsed as Record<string, unknown>;
	const assertions = obj.assertions;
	const passed = obj.passed;
	if (typeof assertions !== "number" || !Number.isInteger(assertions) || assertions < 0) return null;
	if (typeof passed !== "number" || !Number.isInteger(passed) || passed < 0 || passed > assertions) return null;
	const failed = typeof obj.failed === "number" && Number.isInteger(obj.failed) && obj.failed >= 0 ? obj.failed : assertions - passed;
	return { assertions, passed, failed };
}

/** Find a test-reporter JSON object inside noisy stdout (npm banners, warnings, tsx output). */
export function parseReporterJson(stdout: string): ParsedReporter | null {
	const marker = stdout.indexOf('"numTotalTests"');
	if (marker < 0) return null;
	// Walk backwards to the nearest '{' before the marker; if that fails, try earlier '{' positions.
	const starts: number[] = [];
	for (let i = marker; i >= 0 && starts.length < 40; i--) {
		if (stdout[i] === "{") starts.push(i);
	}
	for (const start of starts) {
		// Balanced scan from this '{' (string/escape aware).
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < stdout.length; i++) {
			const ch = stdout[i]!;
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					const parsed = tryParseReporter(stdout.slice(start, i + 1));
					if (parsed) return parsed;
					break;
				}
			}
		}
	}
	return null;
}

function excerpt(text: string, head = 2500, tail = 2500): string {
	const trimmed = text.replace(/\r\n/g, "\n").trim();
	if (trimmed.length <= head + tail + 40) return trimmed;
	return `${trimmed.slice(0, head)}\n…（省略 ${trimmed.length - head - tail} 字符）…\n${trimmed.slice(-tail)}`;
}

function shortHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export interface CheckEvidenceInput {
	checkId: string;
	kind: "check";
	content: string;
	meta: Record<string, unknown>;
}

export interface RunCheckOptions {
	check: AutoCheck;
	root: string;
	signal?: AbortSignal;
	io?: Partial<CheckExecutorIO>;
	defaultTimeoutMs?: number;
	evidence?: (input: CheckEvidenceInput) => Promise<string | undefined> | string | undefined;
}

function baseResult(check: AutoCheck, startedAt: number): Pick<AutoCheckResult, "checkId" | "durationMs"> {
	return { checkId: check.id, durationMs: Math.max(0, Date.now() - startedAt) };
}

async function runExpectCheck(check: AutoCheck, opts: RunCheckOptions, startedAt: number): Promise<AutoCheckResult> {
	const expect = check.expect;
	const base = () => baseResult(check, startedAt);
	if (!expect) {
		return { ...base(), ok: false, reason: "error", summary: "检查定义缺少 expect", output: "", signature: shortHash(`${check.id}|error`) };
	}
	const read = (opts.io?.readFile ?? readInside)(opts.root, expect.file);
	const fileResult = await read;
	if (!fileResult.ok) {
		const reason: AutoCheckFailureReason = fileResult.reason === "outside" ? "error" : "assert_missing";
		const summary = fileResult.reason === "outside" ? `断言路径越界：${expect.file}` : `文件不存在：${expect.file}`;
		return { ...base(), ok: false, reason, summary, output: summary, signature: shortHash(`${check.id}|${reason}|${expect.file}`) };
	}
	let ok = false;
	let detail = "";
	if (expect.contains !== undefined) {
		ok = fileResult.text.includes(expect.contains);
		detail = ok ? `命中 ${JSON.stringify(expect.contains.slice(0, 80))}` : `未找到子串 ${JSON.stringify(expect.contains.slice(0, 80))}`;
	} else if (expect.notContains !== undefined) {
		ok = !fileResult.text.includes(expect.notContains);
		detail = ok ? `未出现 ${JSON.stringify(expect.notContains.slice(0, 80))}` : `仍包含 ${JSON.stringify(expect.notContains.slice(0, 80))}`;
	} else if (expect.jsonPath && expect.jsonPath.length > 0) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fileResult.text);
		} catch {
			return {
				...base(),
				ok: false,
				reason: "assert_mismatch",
				summary: `${expect.file} 不是合法 JSON`,
				output: excerpt(fileResult.text, 1000, 500),
				signature: shortHash(`${check.id}|invalid_json|${expect.file}`),
			};
		}
		let cursor: unknown = parsed;
		let missing = false;
		for (const key of expect.jsonPath) {
			if (cursor === null || cursor === undefined) {
				missing = true;
				break;
			}
			if (Array.isArray(cursor) && /^\d+$/.test(key)) cursor = cursor[Number(key)];
			else if (typeof cursor === "object") cursor = (cursor as Record<string, unknown>)[key];
			else missing = true;
			if (cursor === null || cursor === undefined) {
				missing = true;
				break;
			}
		}
		const empty = missing || cursor === "" || (Array.isArray(cursor) && cursor.length === 0);
		ok = !empty;
		detail = ok ? `命中 ${expect.jsonPath.join(".")}` : `缺少或为空：${expect.jsonPath.join(".")}`;
	}
	const summary = `${ok ? "通过" : "未通过"} · ${detail}`;
	return {
		...base(),
		ok,
		summary,
		output: detail,
		...(ok ? {} : { reason: "assert_mismatch" as const, signature: shortHash(`${check.id}|assert|${detail}`) }),
	};
}

const REPORTER_OUTPUT_FILES = [
	".vitest/json/output.json",
	"vitest-report.json",
	"test-results.json",
	".vitest/output.json",
	"coverage/test-report.json",
];

/** Vitest's JSON reporter writes to a file by default in some configs; fall back to well-known output files. */
async function parseReporterFromFiles(root: string): Promise<{ reporter: ParsedReporter; file: string } | null> {
	for (const rel of REPORTER_OUTPUT_FILES) {
		try {
			const text = await readFile(join(root, ...rel.split("/")), "utf8");
			const reporter = tryParseReporter(text) ?? parseReporterJson(text);
			if (reporter) return { reporter, file: rel };
		} catch {
			// try next candidate
		}
	}
	return null;
}

function physicalLineCount(text: string): number {
	const lines = text.split(/\r?\n/);
	return text.endsWith("\n") ? Math.max(0, lines.length - 1) : lines.length;
}

function compareMetric(actual: number, op: NonNullable<AutoCheck["metric"]>["op"], expected: number): boolean {
	switch (op) {
		case "le":
			return actual <= expected;
		case "lt":
			return actual < expected;
		case "ge":
			return actual >= expected;
		case "gt":
			return actual > expected;
		case "eq":
			return actual === expected;
	}
}

/** Host-evaluated metric check (no shell, target stays editable). */
async function runMetricCheck(check: AutoCheck, opts: RunCheckOptions, startedAt: number): Promise<AutoCheckResult> {
	const metric = check.metric!;
	const base = () => baseResult(check, startedAt);
	const record = (content: string, meta: Record<string, unknown>): string | undefined => {
		try {
			const id = opts.evidence?.({ checkId: check.id, kind: "check", content, meta });
			return typeof id === "string" ? id : undefined;
		} catch {
			return undefined;
		}
	};
	const fail = (reason: AutoCheckFailureReason, summary: string, output: string, signatureKey: string): AutoCheckResult => {
		const evidenceId = record(`${summary}\n${output}`, { checkId: check.id, ok: false, reason, metric });
		return { ...base(), ok: false, reason, summary, output, signature: shortHash(`${check.id}|${signatureKey}`), ...(evidenceId ? { evidenceId } : {}) };
	};

	if (metric.type === "file-lines") {
		const file = await readInside(opts.root, metric.path);
		if (!file.ok) {
			const summary = file.reason === "outside" ? `度量路径越界：${metric.path}` : `度量文件不存在：${metric.path}`;
			return fail(file.reason === "outside" ? "error" : "assert_missing", summary, summary, `${file.reason}|${metric.path}`);
		}
		const actual = physicalLineCount(file.text);
		const ok = compareMetric(actual, metric.op, metric.value);
		const summary = `${ok ? "通过" : "未通过"} · metric ${metric.path} = ${actual} 行（要求 ${metric.op} ${metric.value}）`;
		const evidenceId = record(`${summary}\n`, { checkId: check.id, ok, metric, actual });
		return {
			...base(),
			ok,
			summary,
			output: summary,
			...(ok ? {} : { reason: "assert_mismatch" as const, signature: shortHash(`${check.id}|metric|${actual}|${metric.op}|${metric.value}`) }),
			...(evidenceId ? { evidenceId } : {}),
		};
	}

	// glob-lines: sum physical lines across matching workspace files.
	const { walkWorkspaceFiles } = await import("./acceptance.js");
	const files = (await walkWorkspaceFiles(opts.root)).filter((rel) => pathMatchesGlob(rel, metric.path)).sort();
	if (files.length === 0) {
		return fail("assert_missing", `度量 glob 未匹配到文件：${metric.path}`, "", `glob_missing|${metric.path}`);
	}
	let total = 0;
	for (const rel of files) {
		try {
			total += physicalLineCount(await readFile(join(opts.root, ...rel.split("/")), "utf8"));
		} catch {
			// ignore unreadable file
		}
	}
	const ok = compareMetric(total, metric.op, metric.value);
	const summary = `${ok ? "通过" : "未通过"} · metric ${metric.path}（${files.length} 个文件）= ${total} 行（要求 ${metric.op} ${metric.value}）`;
	const evidenceId = record(`${summary}\n${files.join("\n")}\n`, { checkId: check.id, ok, metric, actual: total, files: files.length });
	return {
		...base(),
		ok,
		summary,
		output: summary,
		...(ok ? {} : { reason: "assert_mismatch" as const, signature: shortHash(`${check.id}|metric|${total}|${metric.op}|${metric.value}`) }),
		...(evidenceId ? { evidenceId } : {}),
	};
}

export async function runCheck(opts: RunCheckOptions): Promise<AutoCheckResult> {
	const { check } = opts;
	const startedAt = Date.now();
	if (check.metric && !check.cmd && !check.expect) return runMetricCheck(check, opts, startedAt);
	if (check.expect && !check.cmd) return runExpectCheck(check, opts, startedAt);

	const base = () => baseResult(check, startedAt);
	const command = check.cmd ?? "";
	const minTests = check.minTests ?? 1;
	const denied = screenCheckCommand(command);
	const timeoutMs = Math.min(MAX_CHECK_TIMEOUT_MS, Math.max(1000, check.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS));
	const record = (content: string, meta: Record<string, unknown>): string | undefined => {
		try {
			const id = opts.evidence?.({ checkId: check.id, kind: "check", content, meta });
			return typeof id === "string" ? id : undefined;
		} catch {
			return undefined;
		}
	};

	if (denied.allowed === false) {
		const summary = `已拒绝：${denied.reason}`;
		const evidenceId = record(`$ ${command}\n[denied] ${denied.reason}`, { checkId: check.id, ok: false, reason: "denied", command });
		return {
			...base(),
			ok: false,
			reason: "denied",
			summary,
			output: `${command}\n[denied] ${denied.reason}`,
			signature: shortHash(`${check.id}|denied|${command}`),
			...(evidenceId ? { evidenceId } : {}),
		};
	}

	const exec = opts.io?.exec ?? execCheckCommand;
	const outcome = await exec(command, { cwd: opts.root, timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) });
	const combinedForEvidence = `$ ${command}\n[exit ${outcome.exitCode}${outcome.timedOut ? " · timed out" : ""}${outcome.aborted ? " · aborted" : ""}]\n\n[stdout]\n${outcome.stdout}\n\n[stderr]\n${outcome.stderr}`;
	const meta: Record<string, unknown> = {
		checkId: check.id,
		command,
		exitCode: outcome.exitCode,
		timedOut: outcome.timedOut,
		aborted: outcome.aborted,
	};

	const finish = (
		partial: Pick<AutoCheckResult, "ok" | "summary" | "reason" | "signature" | "passedTests" | "failedTests" | "totalTests">,
		output: string,
	): AutoCheckResult => {
		const evidenceId = record(combinedForEvidence, { ...meta, ok: partial.ok, reason: partial.reason ?? null, summary: partial.summary });
		return {
			...base(),
			...partial,
			exitCode: outcome.exitCode,
			output: excerpt(output),
			...(evidenceId ? { evidenceId } : {}),
		};
	};

	if (outcome.aborted) return finish({ ok: false, reason: "aborted", summary: "已中止", signature: shortHash(`${check.id}|aborted`) }, "");
	if (outcome.timedOut) {
		return finish(
			{ ok: false, reason: "timeout", summary: `超时（${Math.round(timeoutMs / 1000)}s）`, signature: shortHash(`${check.id}|timeout`) },
			outcome.stderr || outcome.stdout,
		);
	}

	if (check.reporter === "assertions") {
		const output = outcome.stdout || outcome.stderr;
		const parsed = parseAssertionsOutput(outcome.stdout);
		if (!parsed) {
			const reason: AutoCheckFailureReason = outcome.exitCode !== 0 ? "exit_nonzero" : "reporter_parse_error";
			const hint = firstOutputLine(outcome);
			const summary =
				outcome.exitCode !== 0
					? `未通过 · exit ${outcome.exitCode}${hint ? `：${hint}` : ""}（输出里没有可解析的 APP_CHECK_RESULT 断言结果）`
					: "未通过 · exit 0 但输出里没有可解析的 APP_CHECK_RESULT 断言结果";
			return finish({ ok: false, reason, summary, signature: shortHash(`${check.id}|${reason}|${output.slice(-200)}`) }, output);
		}
		const counts = { passedTests: parsed.passed, failedTests: parsed.failed, totalTests: parsed.assertions };
		const minAsserts = check.minAsserts ?? 1;
		if (parsed.assertions === 0) {
			return finish({ ...counts, ok: false, reason: "zero_tests", summary: "未通过 · 0 条断言（空跑 = 失败）", signature: shortHash(`${check.id}|zero_tests`) }, output);
		}
		if (parsed.assertions < minAsserts) {
			return finish(
				{
					...counts,
					ok: false,
					reason: "too_few_tests",
					summary: `未通过 · 仅 ${parsed.assertions} 条断言，低于要求的 ${minAsserts}`,
					signature: shortHash(`${check.id}|too_few_asserts|${parsed.assertions}`),
				},
				output,
			);
		}
		if (outcome.exitCode !== 0 || parsed.passed !== parsed.assertions || parsed.failed > 0) {
			return finish(
				{
					...counts,
					ok: false,
					reason: "assertions_failed",
					summary: `未通过 · exit ${outcome.exitCode} · 断言 ${parsed.passed}/${parsed.assertions} 通过`,
					signature: shortHash(`${check.id}|assertions_failed|${parsed.passed}/${parsed.assertions}|${outcome.stderr.slice(-120)}`),
				},
				output,
			);
		}
		return finish({ ...counts, ok: true, summary: `通过 · exit 0 · 断言 ${parsed.passed}/${parsed.assertions}` }, output);
	}

	if (minTests === 0) {
		const marker = check.successMarker ?? "";
		if (!marker) {
			return finish(
				{ ok: false, reason: "error", summary: "检查定义缺少 successMarker", signature: shortHash(`${check.id}|no_marker`) },
				outcome.stdout || outcome.stderr,
			);
		}
		const markerHit = outcome.stdout.includes(marker);
		const ok = outcome.exitCode === 0 && markerHit;
		if (ok) return finish({ ok: true, summary: `通过 · exit 0 · 命中标记 ${marker}` }, outcome.stdout);
		const reason: AutoCheckFailureReason = outcome.exitCode !== 0 ? "exit_nonzero" : "marker_missing";
		const hint = firstOutputLine(outcome);
		const summary =
			outcome.exitCode !== 0
				? `未通过 · exit ${outcome.exitCode}${hint ? `：${hint}` : ""}（未命中标记 ${marker}）`
				: `未通过 · exit 0 但输出中没有标记 ${marker}`;
		const tail = `${outcome.stdout.slice(-600)}\n${outcome.stderr.slice(-600)}`.trim();
		return finish(
			{ ok: false, reason, summary, signature: shortHash(`${check.id}|${reason}|${tail.slice(-200)}`) },
			outcome.stderr || outcome.stdout,
		);
	}

	// minTests >= 1: structured reporter JSON (stdout, or a well-known reporter output file).
	let reporter = parseReporterJson(outcome.stdout);
	let output = outcome.stdout || outcome.stderr;
	if (!reporter) {
		const fromFile = await parseReporterFromFiles(opts.root);
		if (fromFile) {
			reporter = fromFile.reporter;
			output = `${output}\n[reporter from ${fromFile.file}]`.trim();
		}
	}
	if (!reporter) {
		const reason: AutoCheckFailureReason = outcome.exitCode !== 0 ? "exit_nonzero" : "reporter_parse_error";
		const hint = firstOutputLine(outcome);
		const summary =
			outcome.exitCode !== 0
				? `未通过 · exit ${outcome.exitCode}${hint ? `：${hint}` : ""}（输出里没有可解析的测试报告 JSON）`
				: "未通过 · exit 0 但输出里没有可解析的测试报告 JSON";
		const tail = `${outcome.stdout.slice(-400)}\n${outcome.stderr.slice(-400)}`.trim();
		return finish({ ok: false, reason, summary, signature: shortHash(`${check.id}|${reason}|${tail.slice(-200)}`) }, output);
	}
	const counts = {
		passedTests: reporter.passed,
		failedTests: reporter.failed,
		totalTests: reporter.total,
	};
	if (reporter.total === 0 && reporter.suiteFailures > 0) {
		// The test file(s) failed to load (e.g. the module under test does not exist yet at baseline).
		// Report it as a normal failure so preflight treats red-to-green checks as expected-red
		// instead of blocking on zero_tests, and keep-green checks as baseline_red.
		const detail = reporter.firstSuiteError ? `：${reporter.firstSuiteError}` : "";
		return finish(
			{
				...counts,
				ok: false,
				reason: "exit_nonzero",
				summary: `未通过 · ${reporter.suiteFailures} 个测试套件加载失败（未执行用例）${detail}`,
				signature: shortHash(`${check.id}|suite_failed|${reporter.firstSuiteError ?? ""}`),
			},
			output,
		);
	}
	if (reporter.total === 0) {
		return finish({ ...counts, ok: false, reason: "zero_tests", summary: "未通过 · 通过 0 个用例（跑了 0 个用例 = 失败）", signature: shortHash(`${check.id}|zero_tests`) }, output);
	}
	if (reporter.passed < minTests) {
		return finish(
			{
				...counts,
				ok: false,
				reason: "too_few_tests",
				summary: `未通过 · 通过 ${reporter.passed}/${reporter.total} 个用例，低于要求的 ${minTests}`,
				signature: shortHash(`${check.id}|too_few|${reporter.failing.slice(0, 8).join(",")}`),
			},
			output,
		);
	}
	if (outcome.exitCode !== 0 || reporter.failed > 0) {
		return finish(
			{
				...counts,
				ok: false,
				reason: "exit_nonzero",
				summary: `未通过 · exit ${outcome.exitCode} · 通过 ${reporter.passed}/${reporter.total} 个用例${reporter.failed ? `（${reporter.failed} 失败）` : ""}`,
				signature: shortHash(`${check.id}|fail|${reporter.failing.slice(0, 8).join(",") || outcome.stderr.slice(-200)}`),
			},
			output,
		);
	}
	return finish({ ...counts, ok: true, summary: `通过 · exit 0 · 用例 ${reporter.passed}/${reporter.total}` }, output);
}

export interface RunChecksOptions extends Omit<RunCheckOptions, "check"> {
	checks: readonly AutoCheck[];
}

/** Run checks in order; stops early when the signal is aborted (remaining checks are not run). */
export async function runChecks(opts: RunChecksOptions): Promise<AutoCheckResult[]> {
	const out: AutoCheckResult[] = [];
	for (const check of opts.checks) {
		if (opts.signal?.aborted) break;
		out.push(await runCheck({ ...opts, check }));
	}
	return out;
}
