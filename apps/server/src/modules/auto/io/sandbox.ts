import type { AutoCheck, AutoCheckResult } from "@app/protocol";
import { runCheck } from "./checks.js";

/**
 * Baseline v1 sandbox abstraction. Only `local-restricted` is implemented in Phase 1; container is Phase 2.
 * local-restricted = inherited process environment (same as global) + timeout + process-tree kill + isolated temp workcell copy +
 * readonly dependency cache (see io/deps.ts). It is NOT a Kernel/container security boundary and is reported
 * as such (assurance caps at verified_with_caveats; auto-apply requires container).
 */

export type AutoSandboxMode = "local-restricted" | "container";

export function currentSandboxMode(): AutoSandboxMode {
	return "local-restricted";
}

export function containerAvailable(): boolean {
	return false;
}

export interface SandboxExecCheckInput {
	check: AutoCheck;
	root: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	evidence?: (input: { checkId: string; kind: "check"; content: string; meta: Record<string, unknown> }) => Promise<string | undefined> | string | undefined;
}

export async function execCheckInSandbox(input: SandboxExecCheckInput): Promise<AutoCheckResult> {
	// local-restricted: delegate to the hardened local runner (inherited process env, timeout, process tree kill).
	return await runCheck({
		check: input.check,
		root: input.root,
		...(input.signal ? { signal: input.signal } : {}),
		...(input.timeoutMs !== undefined ? { defaultTimeoutMs: input.timeoutMs } : {}),
		...(input.evidence ? { evidence: input.evidence } : {}),
	});
}
