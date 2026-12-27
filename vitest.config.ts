import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
	plugins: [react()],
	test: {
		projects: [
			{
				extends: true,
				test: {
					name: "unit",
					include: ["packages/**/*.test.ts", "apps/**/*.test.ts"],
					environment: "node",
				},
			},
			{
				extends: true,
				test: {
					name: "web-components",
					include: ["apps/**/*.test.tsx"],
					environment: "jsdom",
					setupFiles: ["apps/web/test/setup.ts"],
				},
			},
			{
				extends: true,
				test: {
					name: "integration",
					include: ["tests/integration/**/*.itest.ts"],
					environment: "node",
					testTimeout: 30_000,
					hookTimeout: 30_000,
				},
			},
		],
	},
});
