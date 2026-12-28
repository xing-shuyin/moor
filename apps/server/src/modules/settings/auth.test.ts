import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openAppDatabase } from "../../infra/db/index.js";
import { AccessAuth, extractRequestToken, readAccessCookie } from "./auth.js";
import { SettingsService } from "./service.js";

describe("access token auth", () => {
	async function makeSettings() {
		const dir = await mkdtemp(join(tmpdir(), "moor-auth-"));
		return new SettingsService(openAppDatabase(dir).db);
	}

	it("persists accessToken and updates it", async () => {
		const settings = await makeSettings();
		expect((await settings.get()).accessToken).toBeNull();
		const updated = await settings.update({ accessToken: "secret-123" });
		expect(updated.accessToken).toBe("secret-123");
		expect((await settings.get()).accessToken).toBe("secret-123");
		const cleared = await settings.update({ accessToken: null });
		expect(cleared.accessToken).toBeNull();
	});

	it("verifies tokens and tracks updates", async () => {
		const settings = await makeSettings();
		const auth = new AccessAuth(settings);
		await auth.init();
		expect(auth.isEnabled()).toBe(false);
		expect(auth.verify("anything")).toBe(true);

		const stored = await settings.update({ accessToken: "abc12345" });
		auth.syncFromStored(stored);
		expect(auth.isEnabled()).toBe(true);
		expect(auth.verify("abc12345")).toBe(true);
		expect(auth.verify("abc12346")).toBe(false);
		expect(auth.verify("abc")).toBe(false);
		expect(auth.verify(null)).toBe(false);
	});

	it("reads cookie and bearer headers", () => {
		expect(readAccessCookie("foo=1; moor_access=my%20token; bar=2")).toBe("my token");
		expect(extractRequestToken({ authorization: "Bearer tok-1", cookie: "moor_access=tok-2" })).toBe("tok-1");
		expect(extractRequestToken({ cookie: "moor_access=tok-2" })).toBe("tok-2");
		expect(extractRequestToken({})).toBeNull();
	});
});
