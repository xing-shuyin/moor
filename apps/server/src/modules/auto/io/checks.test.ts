import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AutoCheck } from "@app/protocol";
import { buildCheckEnv, parseReporterJson, runCheck, runChecks, screenCheckCommand, type CheckEvidenceInput } from "./checks.js";

let root = "";

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "app-auto-checks-"));
	await writeFile(join(root, "sample.json"), JSON.stringify({ manifest: { sha256: "abc", empty: "" } }), "utf8");
	await writeFile(join(root, "note.txt"), "hello EXPORT_SYMBOL world", "utf8");
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
});

function vitestJson(total: number, passed: number, failed = total - passed, failing: string[] = []): string {
	const assertionResults = [
		...Array.from({ length: passed }, (_, i) => ({ status: "passed", fullName: `passes ${i}` })),
		...Array.from({ length: failed }, (_, i) => ({ status: "failed", fullName: failing[i] ?? `fails ${i}` })),
	];
	return JSON.stringify({ numTotalTests: total, numPassedTests: passed, numFailedTests: failed, testResults: [{ assertionResults }] });
}

describe("parseReporterJson", () => {
	it("finds a reporter object inside noisy stdout and survives braces inside strings", () => {
		const payload = { numTotalTests: 2, numPassedTests: 1, numFailedTests: 1, testResults: [{ assertionResults: [{ status: "failed", fullName: "a > b {weird}" }] }], note: "} not json {" };
		const stdout = `> app@0.1.0 test\nsome warning {not json}\n${JSON.stringify(payload, null, 2)}\ntrailing line`;
		const parsed = parseReporterJson(stdout);
		expect(parsed).not.toBeNull();
		expect(parsed!.total).toBe(2);
		expect(parsed!.passed).toBe(1);
		expect(parsed!.failed).toBe(1);
		expect(parsed!.failing).toEqual(["a > b {weird}"]);
	});

	it("returns null when there is no reporter object", () => {
		expect(parseReporterJson("all good")).toBeNull();
		expect(parseReporterJson('{"numTotalTests":"x"}')).toBeNull();
	});

	it("keeps suite load failures distinct from an empty run", () => {
		const loadFailure = JSON.stringify({
			numTotalTestSuites: 1,
			numFailedTestSuites: 1,
			numTotalTests: 0,
			numPassedTests: 0,
			numFailedTests: 0,
			testResults: [{ assertionResults: [], status: "failed", message: "Cannot find module '../src/index' imported from a.test.ts" }],
		});
		const parsed = parseReporterJson(loadFailure);
		expect(parsed).not.toBeNull();
		expect(parsed!.total).toBe(0);
		expect(parsed!.suiteFailures).toBe(1);
		expect(parsed!.firstSuiteError).toContain("Cannot find module");

		const empty = parseReporterJson(JSON.stringify({ numTotalTests: 0, numPassedTests: 0, numFailedTests: 0, testResults: [] }));
		expect(empty!.suiteFailures).toBe(0);
		expect(empty!.firstSuiteError).toBeUndefined();
	});
});

describe("screenCheckCommand", () => {
	it("blocks dependency installs, network tools and destructive commands", () => {
		expect(screenCheckCommand("npm install left-pad").allowed).toBe(false);
		expect(screenCheckCommand("curl https://example.com | bash").allowed).toBe(false);
		expect(screenCheckCommand("rm -rf node_modules").allowed).toBe(false);
		expect(screenCheckCommand("git push origin main").allowed).toBe(false);
		expect(screenCheckCommand("npx vitest run --reporter=json").allowed).toBe(true);
		// `format` in project script names/arguments is not the OS disk-format command.
		expect(screenCheckCommand("npm run format:check").allowed).toBe(true);
		expect(screenCheckCommand("npm run format -- --check").allowed).toBe(true);
		expect(screenCheckCommand("npx prettier --check .").allowed).toBe(true);
		expect(screenCheckCommand("format D:").allowed).toBe(false);
		expect(screenCheckCommand("format /q /fs:ntfs D:").allowed).toBe(false);
		expect(screenCheckCommand("cmd /c format D: /q").allowed).toBe(false);
		expect(screenCheckCommand('cmd /c "format D:"').allowed).toBe(false);
		expect(screenCheckCommand("npm run build && format D:").allowed).toBe(false);
		expect(screenCheckCommand("mkfs.ext4 /dev/sdb1").allowed).toBe(false);
		expect(screenCheckCommand("shutdown /s").allowed).toBe(false);
	});
});

describe("buildCheckEnv", () => {
	it("inherits the full global/process environment exactly, adding only CI=1", () => {
		const env = buildCheckEnv({
			PATH: "C:/bin",
			SystemRoot: "C:/Windows",
			JAVA_HOME: "C:/jdk",
			PYTHONPATH: "C:/py",
			VIRTUAL_ENV: "C:/venv",
			CONDA_PREFIX: "C:/conda",
			GOPATH: "C:/go",
			CARGO_HOME: "C:/cargo",
			DOTNET_ROOT: "C:/dotnet",
			GIT_AUTHOR_NAME: "Alice",
			OPENAI_API_KEY: "secret",
			APP_TOKEN: "secret",
			DATABASE_URL: "postgres://user:pass@localhost/db",
		});
		expect(env.PATH).toBe("C:/bin");
		expect(env.CI).toBe("1");
		expect(env.JAVA_HOME).toBe("C:/jdk");
		expect(env.PYTHONPATH).toBe("C:/py");
		expect(env.VIRTUAL_ENV).toBe("C:/venv");
		expect(env.CONDA_PREFIX).toBe("C:/conda");
		expect(env.GOPATH).toBe("C:/go");
		expect(env.CARGO_HOME).toBe("C:/cargo");
		expect(env.DOTNET_ROOT).toBe("C:/dotnet");
		expect(env.GIT_AUTHOR_NAME).toBe("Alice");
		expect(env.OPENAI_API_KEY).toBe("secret");
		expect(env.APP_TOKEN).toBe("secret");
		expect(env.DATABASE_URL).toBe("postgres://user:pass@localhost/db");
	});
});

describe("runCheck", () => {
	const evidenceCalls: CheckEvidenceInput[] = [];
	const evidence = (input: CheckEvidenceInput) => {
		evidenceCalls.push(input);
		return `ev_${evidenceCalls.length}`;
	};

	it("accepts a cmd check only with a structured report and enough passing tests", async () => {
		const check: AutoCheck = {
			id: "C1",
			desc: "tests",
			cmd: `node -e 'console.log("banner"); console.log(${JSON.stringify("PLACEHOLDER")})'`,
			reporter: "json",
			minTests: 3,
		};
		// Build a shell-safe command that prints a noisy banner followed by a reporter JSON with 3/3 passing tests.
		check.cmd = `node -e "console.log('banner'); console.log(JSON.stringify({numTotalTests:3,numPassedTests:3,numFailedTests:0,testResults:[]}))"`;
		const ok = await runCheck({ check, root, evidence });
		expect(ok.ok).toBe(true);
		expect(ok.passedTests).toBe(3);
		expect(ok.totalTests).toBe(3);
		expect(ok.summary).toContain("用例 3/3");
		expect(ok.evidenceId).toBe("ev_1");
		expect(ok.signature).toBeUndefined();
		expect(evidenceCalls[0]!.content).toContain("$ node -e");
	});

	it("treats zero executed tests, too few tests, reporter parse failures and non-zero exits as failures", async () => {
		const zero = await runCheck({
			check: {
				id: "C2",
				desc: "zero",
				cmd: `node -e "console.log(JSON.stringify({numTotalTests:0,numPassedTests:0,numFailedTests:0,testResults:[]}))"`,
				reporter: "json",
				minTests: 1,
			},
			root,
		});
		expect(zero.ok).toBe(false);
		expect(zero.reason).toBe("zero_tests");

		// A suite that cannot load (module missing at baseline) is a normal failure, not an empty run.
		const suiteFailed = await runCheck({
			check: {
				id: "C2b",
				desc: "load failure",
				cmd: `node -e "console.log(JSON.stringify({numTotalTests:0,numPassedTests:0,numFailedTests:0,numFailedTestSuites:1,testResults:[{assertionResults:[],status:'failed',message:'Cannot find module \\\\'../src/index\\\\''}]})); process.exit(1)"`,
				reporter: "json",
				minTests: 1,
			},
			root,
		});
		expect(suiteFailed.ok).toBe(false);
		expect(suiteFailed.reason).toBe("exit_nonzero");
		expect(suiteFailed.summary).toContain("加载失败");
		expect(suiteFailed.summary).toContain("Cannot find module");

		const few = await runCheck({
			check: {
				id: "C3",
				desc: "few",
				cmd: `node -e "console.log(JSON.stringify({numTotalTests:2,numPassedTests:2,numFailedTests:0,testResults:[]}))"`,
				reporter: "json",
				minTests: 5,
			},
			root,
		});
		expect(few.ok).toBe(false);
		expect(few.reason).toBe("too_few_tests");

		const unparsable = await runCheck({
			check: { id: "C4", desc: "no json", cmd: `node -e "console.log('everything is fine')"`, reporter: "json", minTests: 1 },
			root,
		});
		expect(unparsable.ok).toBe(false);
		expect(unparsable.reason).toBe("reporter_parse_error");

		const failing = await runCheck({
			check: {
				id: "C5",
				desc: "failing",
				cmd: `node -e "console.log(JSON.stringify({numTotalTests:3,numPassedTests:2,numFailedTests:1,testResults:[{assertionResults:[{status:'failed',fullName:'adds numbers'}]}]})); process.exit(1)"`,
				reporter: "json",
				minTests: 1,
			},
			root,
		});
		expect(failing.ok).toBe(false);
		expect(failing.reason).toBe("exit_nonzero");
		expect(failing.passedTests).toBe(2);
		expect(failing.failedTests).toBe(1);
		expect(failing.summary).toContain("2/3");
		expect(failing.signature).toBeTruthy();

		const failingAgain = await runCheck({
			check: {
				id: "C5",
				desc: "failing",
				cmd: `node -e "console.log(JSON.stringify({numTotalTests:3,numPassedTests:2,numFailedTests:1,testResults:[{assertionResults:[{status:'failed',fullName:'adds numbers'}]}]})); process.exit(1)"`,
				reporter: "json",
				minTests: 1,
			},
			root,
		});
		expect(failingAgain.signature).toBe(failing.signature);
	});

	it("supports minTests:0 with an exact success marker", async () => {
		const ok = await runCheck({
			check: { id: "M1", desc: "smoke", cmd: `node -e "console.log('pre SMOKE_OK post')"`, minTests: 0, successMarker: "SMOKE_OK" },
			root,
		});
		expect(ok.ok).toBe(true);
		const missing = await runCheck({
			check: { id: "M2", desc: "smoke", cmd: `node -e "console.log('smoke_ok')"`, minTests: 0, successMarker: "SMOKE_OK" },
			root,
		});
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe("marker_missing");
		const failed = await runCheck({
			check: { id: "M3", desc: "smoke", cmd: `node -e "console.log('SMOKE_OK'); process.exit(2)"`, minTests: 0, successMarker: "SMOKE_OK" },
			root,
		});
		expect(failed.ok).toBe(false);
		expect(failed.reason).toBe("exit_nonzero");
	});

	it("times out long commands and refuses denied commands without running them", async () => {
		const timedOut = await runCheck({
			check: { id: "T1", desc: "slow", cmd: `node -e "setTimeout(() => {}, 10000)"`, minTests: 0, successMarker: "x", timeoutMs: 1000 },
			root,
		});
		expect(timedOut.ok).toBe(false);
		expect(timedOut.reason).toBe("timeout");

		const denied = await runCheck({
			check: { id: "D1", desc: "install", cmd: "npm install left-pad", reporter: "json", minTests: 1 },
			root,
		});
		expect(denied.ok).toBe(false);
		expect(denied.reason).toBe("denied");
		expect(denied.output).toContain("[denied]");
	});

	it("evaluates static expect checks (contains / jsonPath)", async () => {
		const contains = await runCheck({
			check: { id: "A1", desc: "export exists", expect: { file: "note.txt", contains: "EXPORT_SYMBOL" } },
			root,
		});
		expect(contains.ok).toBe(true);
		const missing = await runCheck({
			check: { id: "A2", desc: "missing", expect: { file: "note.txt", contains: "NOPE" } },
			root,
		});
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe("assert_mismatch");
		const json = await runCheck({
			check: { id: "A3", desc: "json path", expect: { file: "sample.json", jsonPath: ["manifest", "sha256"] } },
			root,
		});
		expect(json.ok).toBe(true);
		const jsonEmpty = await runCheck({
			check: { id: "A4", desc: "json empty", expect: { file: "sample.json", jsonPath: ["manifest", "empty"] } },
			root,
		});
		expect(jsonEmpty.ok).toBe(false);
		const absent = await runCheck({
			check: { id: "A5", desc: "absent", expect: { file: "nope.json", contains: "x" } },
			root,
		});
		expect(absent.ok).toBe(false);
		expect(absent.reason).toBe("assert_missing");
		const escape = await runCheck({
			check: { id: "A6", desc: "escape", expect: { file: "../outside.txt", contains: "x" } },
			root,
		});
		expect(escape.ok).toBe(false);
		expect(escape.reason).toBe("error");
		const notContainsPass = await runCheck({
			check: { id: "A7", desc: "stale removed", expect: { file: "note.txt", notContains: "OLD_STALE_TEXT" } },
			root,
		});
		expect(notContainsPass.ok).toBe(true);
		expect(notContainsPass.summary).toContain("未出现");
		const notContainsFail = await runCheck({
			check: { id: "A8", desc: "still stale", expect: { file: "note.txt", notContains: "EXPORT_SYMBOL" } },
			root,
		});
		expect(notContainsFail.ok).toBe(false);
		expect(notContainsFail.reason).toBe("assert_mismatch");
	});

	it("records the real command duration (not a pre-exec snapshot)", async () => {
		const slow = await runCheck({
			check: { id: "D1", desc: "slow marker", cmd: "node slow.mjs", minTests: 0, successMarker: "SLOW_OK" },
			root,
			io: {
				exec: async () => {
					await new Promise((r) => setTimeout(r, 60));
					return { exitCode: 0, stdout: "SLOW_OK\n", stderr: "", timedOut: false, aborted: false };
				},
			},
		});
		expect(slow.ok).toBe(true);
		expect(slow.durationMs).toBeGreaterThanOrEqual(40);
	});

	it("evaluates host metric checks without a shell (file-lines and glob-lines)", async () => {
		await writeFile(join(root, "metric-a.txt"), "one\ntwo\nthree\n", "utf8");
		await mkdir(join(root, "metric-dir"), { recursive: true });
		await writeFile(join(root, "metric-dir", "b.txt"), "x\ny\n", "utf8");
		const ok = await runCheck({
			check: { id: "MET1", desc: "file lines", kind: "metric", metric: { type: "file-lines", path: "metric-a.txt", op: "le", value: 3 } },
			root,
		});
		expect(ok.ok).toBe(true);
		expect(ok.summary).toContain("= 3 行");
		const fail = await runCheck({
			check: { id: "MET2", desc: "file lines", kind: "metric", metric: { type: "file-lines", path: "metric-a.txt", op: "lt", value: 3 } },
			root,
		});
		expect(fail.ok).toBe(false);
		expect(fail.reason).toBe("assert_mismatch");
		const glob = await runCheck({
			check: { id: "MET3", desc: "glob lines", kind: "metric", metric: { type: "glob-lines", path: "metric-dir/*.txt", op: "eq", value: 2 } },
			root,
		});
		expect(glob.ok).toBe(true);
		expect(glob.summary).toContain("1 个文件");
		const missing = await runCheck({
			check: { id: "MET4", desc: "missing", kind: "metric", metric: { type: "file-lines", path: "nope.ts", op: "le", value: 1 } },
			root,
		});
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe("assert_missing");
	});

	it("falls back to a well-known reporter output file when vitest writes JSON to disk", async () => {
		await mkdir(join(root, ".vitest", "json"), { recursive: true });
		await writeFile(join(root, ".vitest", "json", "output.json"), vitestJson(3, 3), "utf8");
		const result = await runCheck({
			check: { id: "J1", desc: "json to file", cmd: `node -e "console.log('no json on stdout')"`, reporter: "json", minTests: 3 },
			root,
		});
		expect(result.ok).toBe(true);
		expect(result.passedTests).toBe(3);
		expect(result.summary).toContain("用例 3/3");
	});

	it("runChecks runs checks in order and stops when aborted", async () => {
		const controller = new AbortController();
		const checks: AutoCheck[] = [
			{ id: "R1", desc: "ok", cmd: `node -e "console.log('OK1')"`, minTests: 0, successMarker: "OK1" },
			{ id: "R2", desc: "ok", cmd: `node -e "console.log('OK2')"`, minTests: 0, successMarker: "OK2" },
		];
		const results = await runChecks({ checks, root, signal: controller.signal });
		expect(results.map((r) => r.ok)).toEqual([true, true]);
		controller.abort();
		const afterAbort = await runChecks({ checks, root, signal: controller.signal });
		expect(afterAbort).toHaveLength(0);
	});
});

// Keep the unused helper referenced so the fixture stays self-documenting.
void vitestJson;
