import { describe, expect, it } from "vitest";
import { isRetryableModelError, shouldRetryModelStep } from "./model-retry.js";

describe("model-retry", () => {
	it("treats gateway restarts and interrupted streams as transient", () => {
		expect(isRetryableModelError("Model stream interrupted: terminated")).toBe(true);
		expect(isRetryableModelError("Model stream interrupted: other side closed")).toBe(true);
		expect(isRetryableModelError("Cannot reach magpie gateway at http://127.0.0.1:3425: fetch failed")).toBe(true);
		expect(isRetryableModelError("magpie CLI found but its gateway is not running")).toBe(true);
		expect(isRetryableModelError("magpie gateway 503: Service Unavailable")).toBe(true);
		expect(isRetryableModelError("magpie gateway error: rate limit exceeded")).toBe(true);
	});

	it("keeps deterministic failures non-retryable", () => {
		expect(isRetryableModelError("magpie gateway 401: Unauthorized")).toBe(false);
		expect(isRetryableModelError("Model \"x\" is not available")).toBe(false);
		expect(isRetryableModelError("This model's maximum context length is 128000 tokens")).toBe(false);
		expect(isRetryableModelError("")).toBe(false);
	});

	it("retries a transient failed step even when partial deltas were already streamed", () => {
		expect(
			shouldRetryModelStep({
				stopReason: "error",
				errorMessage: "Model stream interrupted: terminated",
				streamed: true,
				overflow: false,
				aborted: false,
				retries: 0,
				maxRetries: 5,
			}),
		).toBe(true);
		expect(
			shouldRetryModelStep({
				stopReason: "error",
				errorMessage: "Model stream interrupted: terminated",
				streamed: true,
				overflow: false,
				aborted: false,
				retries: 5,
				maxRetries: 5,
			}),
		).toBe(false);
	});
});
